import { transientInstallFailure } from "./install-retry.ts";
import { cleanupAfterTasks, pause, throwIfCancelled } from "../runtime/invocation.ts";
import { npmEnvironment } from "./npm-environment.ts";
import { readConfigInput, parseConfigInput } from "./config-input.ts";
import { spawn } from "../runtime/invocation.ts";
import { validateInstallCertificates, npmCertificate, installNetworkEnvironment, type NpmCertificate } from "./install-network.ts";
import { ignoredInstallScripts } from "./install-scripts.ts";
import { installerCredentials, installerOutputTail } from "./install-diagnostics.ts";
import { readBunfig, installConfig, installConcurrency, resolutionPolicy, type InstallPolicy } from "./bunfig.ts";
import { catalogs } from "./catalogs.ts";
import { packageLicense } from "./inventory.ts";
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { canonicalJSON, object, sha256 } from "../oci/digest.ts";
import { archivePath, type TarEntry } from "../oci/tar.ts";
import type { Platform } from "../oci/types.ts";
import type { Workspace } from "./workspace.ts";
import type { Project } from "./config.ts";
import { fileEntries, hashFile, OUTPUT_DIRECTORY } from "./files.ts";
import { mapFiles } from "./concurrency.ts";
import { nativeLimits, runpathEntries } from "./native-metadata.ts";
import type { Toolchain } from "./toolchain.ts";

const dependencyFields = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"] as const;
export interface DependencyPlan { npmCertificate?: NpmCertificate; installPolicy?: InstallPolicy; manifest: Record<string, unknown>; workspace?: Workspace; workspaceSources?: Record<string, string>; lock?: Record<string, unknown>; npmrc?: string; registry: string; resolution: Record<string, string>; patches: Record<string, string> }
/** `origin: "vendored"` marks self-reported package.json metadata from a host-supplied tree that no lockfile verifies. */
export interface InventoryEntry { path: string; name: string; version: string; license?: string; ignoredInstallScripts?: string[]; origin?: "vendored" }
/** `runpath` holds DT_RUNPATH entries, or DT_RPATH entries when no DT_RUNPATH exists, in ELF order and unexpanded. */
export interface NativeBinary { path: string; architecture: string; needed: string[]; runpath?: string[] }
export interface OmittedAddon { path: string; reason: "foreign-format" | "foreign-architecture" }

const ELF_MAGIC = Buffer.from([0x7f, 0x45, 0x4c, 0x46]);
const elfMachine = (platform: Platform) => platform.architecture === "amd64" ? 62 : 183;

/**
 * Packages such as @temporalio/core-bridge or snowflake-sdk ship one prebuilt
 * `.node` per supported platform inside a single tree and select one at
 * runtime. Only the target's little-endian ELF64 addon is packaged; a `.node`
 * file in a recognized foreign format or architecture cannot load on the target, so
 * it is omitted from the image instead of failing the build.
 */
export async function classifyAddon(path: string, platform: Platform): Promise<{ elf?: NativeBinary; omit?: OmittedAddon["reason"] }> {
  const file = await open(path, "r");
  const header = Buffer.alloc(64);
  let bytesRead: number;
  try { ({ bytesRead } = await file.read(header, 0, header.length, 0)); } finally { await file.close(); }
  if (!header.subarray(0, 4).equals(ELF_MAGIC)) {
    const magic = header.subarray(0, 4).toString("hex");
    const macho = ["feedface", "cefaedfe", "feedfacf", "cffaedfe", "cafebabe", "bebafeca", "cafebabf", "bfbafeca"].includes(magic);
    const windows = bytesRead >= 2 && header.subarray(0, 2).toString() === "MZ";
    if (macho || windows) return { omit: "foreign-format" };
    throw new Error(`Unrecognized native addon format: ${path}`);
  }
  if (![1, 2].includes(header[4]!) || ![1, 2].includes(header[5]!) || bytesRead < (header[4] === 1 ? 52 : 64)) throw new Error(`Invalid native ELF header: ${path}`);
  if (header[4] !== 2 || header[5] !== 1 || ![0, 3].includes(header[7]!)) return { omit: "foreign-format" };
  if (header.readUInt16LE(18) !== elfMachine(platform)) return { omit: "foreign-architecture" };
  if (header.readUInt16LE(16) !== 3) throw new Error(`Native addon must be an ELF shared object: ${path}`);
  return { elf: await inspectELF(path, platform) };
}

/** Records packaged and omitted `.node` files per package; a package that ships addons but none for the target still fails. */
export class AddonLedger {
  private readonly packages = new Map<string, { kept: number; omitted: OmittedAddon[] }>();
  /** `owner` maps an addon path to its owning package path; without it the nearest named package.json owns the addon. */
  constructor(private readonly platform: Platform, private readonly root: string, private readonly owner?: (path: string) => string) {}
  private async entry(file: string, path: string) {
    if (this.owner) {
      const key = this.owner(path);
      let record = this.packages.get(key);
      if (!record) { record = { kept: 0, omitted: [] }; this.packages.set(key, record); }
      return record;
    }
    // Unnamed package.json files only establish module scope, not package ownership.
    // Never consult manifests outside the frozen runtime tree.
    let directory = dirname(file), depth = 0;
    while (true) {
      try {
        const manifest = object(JSON.parse(await readFile(join(directory, "package.json"), "utf8")), "Native addon package.json");
        if (typeof manifest.name === "string" && manifest.name.length) break;
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      if (directory === this.root || dirname(directory) === directory) { directory = dirname(file); depth = 0; break; }
      directory = dirname(directory); depth++;
    }
    const segments = path.split("/");
    const key = segments.slice(0, Math.max(0, segments.length - 1 - depth)).join("/") || ".";
    let record = this.packages.get(key);
    if (!record) { record = { kept: 0, omitted: [] }; this.packages.set(key, record); }
    return record;
  }
  async keep(file: string, path: string): Promise<void> { (await this.entry(file, path)).kept++; }
  async omit(file: string, path: string, reason: OmittedAddon["reason"]): Promise<void> { (await this.entry(file, path)).omitted.push({ path, reason }); }
  /** Returns every omitted addon in path order; throws when a package retains no addon for the target. */
  finish(): OmittedAddon[] {
    const omitted: OmittedAddon[] = [];
    for (const [pkg, record] of this.packages) {
      if (!record.kept) throw new Error(`Native addon package has no ${this.platform.os}/${this.platform.architecture} build: ${pkg} (omitted ${record.omitted.map((o) => o.path).join(", ")})`);
      omitted.push(...record.omitted);
    }
    return omitted.sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
  }
}

/** Inspects a runtime file for the target; returns null when a `.node` file built for another platform was omitted. */
export async function inspectRuntimeFile(file: string, path: string, platform: Platform, ledger: AddonLedger): Promise<NativeBinary | undefined | null> {
  if (!path.endsWith(".node")) return inspectELF(file, platform);
  const addon = await classifyAddon(file, platform);
  if (addon.omit) { await ledger.omit(file, path, addon.omit); return null; }
  await ledger.keep(file, path);
  return addon.elf;
}

/** Omit links to omitted addons as well, so the packaged tree has no dangling addon aliases. */
export async function includeRuntimeLink(file: string, path: string, target: string, platform: Platform, ledger: AddonLedger): Promise<boolean> {
  if ((!path.endsWith(".node") && !target.endsWith(".node")) || !(await lstat(target)).isFile()) return true;
  const addon = await classifyAddon(target, platform);
  if (addon.omit) { await ledger.omit(file, path, addon.omit); return false; }
  await ledger.keep(file, path);
  return true;
}

export function packageRoot(value: string): string {
  const match = /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+/.exec(value);
  if (!match || (value[match[0].length] !== undefined && value[match[0].length] !== "/") || value.split("/").some((p) => !p || p === "." || p === "..")) throw new Error(`Invalid external package: ${value}`);
  return match[0];
}

function validateDeclarations(manifest: Record<string, unknown>, root: Record<string, unknown>): void {
  for (const field of dependencyFields) {
    if (Buffer.compare(Buffer.from(canonicalJSON(manifest[field] ?? {})), Buffer.from(canonicalJSON(root[field] ?? {})))) throw new Error(`package.json and bun.lock disagree on ${field}; run bun install first`);
  }
  const optionalPeers = Object.entries(object(manifest.peerDependenciesMeta ?? {}, "peerDependenciesMeta")).filter(([, value]) => object(value, "Peer metadata").optional === true).map(([name]) => name).sort();
  if (!Array.isArray(root.optionalPeers ?? []) || !(root.optionalPeers as unknown[] | undefined ?? []).every((name) => typeof name === "string") || JSON.stringify(optionalPeers) !== JSON.stringify([...(root.optionalPeers as string[] | undefined ?? [])].sort())) throw new Error("package.json and bun.lock disagree on optional peers");
}

export function validateLock(manifest: Record<string, unknown>, input: unknown, workspace?: Workspace): Record<string, unknown> {
  const lock = object(input, "bun.lock");
  if ((lock.lockfileVersion !== 1 && lock.lockfileVersion !== 2) || (lock.configVersion !== undefined && lock.configVersion !== 1)) throw new Error("Unsupported bun.lock schema; use a supported Bun text lockfile (version 1 or 2)");
  const workspaces = object(lock.workspaces, "bun.lock workspaces");
  const packages = workspace?.packages ?? [{ path: "", manifest }];
  if (JSON.stringify(Object.keys(workspaces).sort()) !== JSON.stringify(packages.map((p) => p.path).sort())) throw new Error("Workspace membership and bun.lock disagree; run bun install first");
  for (const pkg of packages) {
    const record = object(workspaces[pkg.path], "bun.lock workspace");
    validateDeclarations(pkg.manifest, record);
    if (workspace && (record.name !== pkg.manifest.name || record.version !== pkg.manifest.version)) throw new Error(`Workspace name/version and bun.lock disagree: ${pkg.path || "."}`);
  }
  const definitions = catalogs(manifest);
  for (const [field, expected] of [["catalog", definitions.catalog], ["catalogs", definitions.catalogs], ["overrides", manifest.overrides ?? manifest.resolutions ?? {}], ["patchedDependencies", manifest.patchedDependencies ?? {}]] as const) {
    if (Buffer.compare(Buffer.from(canonicalJSON(expected)), Buffer.from(canonicalJSON(lock[field] ?? {})))) throw new Error(`package.json and bun.lock disagree on ${field}`);
  }
  for (const [id, record] of Object.entries(object(lock.packages, "bun.lock packages"))) {
    if (workspace && Array.isArray(record) && record.length === 1 && typeof record[0] === "string" && record[0].includes("@workspace:")) {
      const [name, path] = record[0].split("@workspace:");
      if (!workspace.packages.some((p) => p.path && p.path === path && p.manifest.name === name) || id !== name) throw new Error(`Invalid workspace lock entry: ${id}`);
      continue;
    }
    if (!Array.isArray(record) || record.length !== 4 || typeof record[0] !== "string" || !/^(@[^/]+\/)?[^@]+@\d+\.\d+\.\d+(?:[-+].+)?$/.test(record[0])
      || typeof record[1] !== "string" || typeof record[3] !== "string" || !/^sha(?:256|384|512)-[A-Za-z0-9+/]+=*$/.test(record[3])) throw new Error(`Unsupported non-registry or integrity-free lock entry: ${id}`);
    object(record[2], "Lock package metadata");
    if (record[1]) {
      const url = new URL(record[1]);
      if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("Lock package URLs must use HTTPS without credentials or query parameters");
    }
  }
  return lock;
}

/**
 * `workspaceSourceDigests` hashes the referenced workspace members under `root`,
 * which every build and closure report needs as a cache input. It requires `root`
 * to be a source snapshot: only a snapshot has already applied the exclusions that
 * decide which member files reach the image, and reproducing them over a working
 * tree is impossible before the required inputs and explicitly selected assets are
 * known. Offline diagnostics use the plan for its lock and npm policy alone, so
 * they turn the hashing off rather than walk a tree a build would never package.
 */
export async function dependencyPlan(project: Project, root: string, validateCredentials = true, certificate?: NpmCertificate, workspaceSourceDigests = true): Promise<DependencyPlan> {
  const workspace = project.workspace;
  const manifest = workspace?.packages[0]!.manifest ?? object(JSON.parse(project.manifestText), "package.json");
  const hasDependencies = dependencyFields.some((field) => Object.keys(object(manifest[field] ?? {}, field)).length);
  let lock: Record<string, unknown> | undefined;
  if (hasDependencies || workspace) {
    let text: string;
    try { text = await readFile(join(root, "bun.lock"), "utf8"); } catch { throw new Error("Dependencies require a text bun.lock; run bun install first (bun.lockb is not supported)"); }
    lock = validateLock(manifest, Bun.JSONC.parse(text), workspace);
  }
  const patches: Record<string, string> = {};
  for (const path of Object.values(object(manifest.patchedDependencies ?? {}, "patchedDependencies"))) {
    if (typeof path !== "string") throw new Error("Invalid patch path");
    archivePath(path);
    patches[path] = await hashFile(join(root, path));
  }
  const resolution: Record<string, string> = {};
  let npmrc: string | undefined;
  try { npmrc = await readConfigInput(workspace?.directory ?? project.directory, ".npmrc"); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (npmrc) {
    const lines: string[] = [];
    for (const line of npmrc.split(/\r?\n/)) {
      if (!line.trim() || /^[#;]/.test(line.trim())) continue;
      const equals = line.indexOf("=");
      if (equals < 1) throw new Error("Unsupported .npmrc line");
      const key = line.slice(0, equals).trim();
      if (key === "cafile") continue;
      const value = line.slice(equals + 1).trim().replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name: string) => {
        return npmEnvironment(name, validateCredentials || /^(?:@[^:]+:)?registry$/.test(key));
      });
      if (/^(?:@[^:]+:)?registry$/.test(key)) {
        const url = new URL(value);
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) throw new Error("npm registries must use HTTPS without embedded credentials");
        resolution[key] = url.toString();
      } else if (!/^(?:\/\/[^\s=]+:)?(?:_authToken|_auth|username|_password|always-auth)$/.test(key)) throw new Error(`Unsupported .npmrc option: ${key}`);
      lines.push(`${key}=${value}`);
    }
    const registryHosts = new Set(["registry.npmjs.org", ...Object.values(resolution).map((value) => new URL(value).host)]);
    for (const line of lines) {
      const key = line.slice(0, line.indexOf("="));
      if (/^\/\//.test(key)) {
        let host: string;
        try { host = new URL(`https:${key.slice(0, key.lastIndexOf(":"))}`).host; } catch { throw new Error("Invalid npm credential scope"); }
        if (!registryHosts.has(host)) throw new Error("npm credential scopes must match a declared registry host");
      } else if (["_authToken", "_auth", "username", "_password"].includes(key)) throw new Error("npm credentials require an explicit registry host scope");
    }
    npmrc = lines.join("\n") + "\n";
  }
  const workspaceSources: Record<string, string> = {};
  if (workspace) {
    // Collecting the references validates every manifest and lock dependency map, which
    // is a contract check on the plan itself: it runs at every depth, hashed or not.
    const referenced = new Set<string>();
    const references = [...workspace.packages.map((p) => p.manifest), ...Object.values(object(lock!.packages, "packages")).filter(Array.isArray).map((r) => r[2] ?? {})];
    for (const value of references) for (const field of ["dependencies", "optionalDependencies", "peerDependencies"]) {
      for (const name of Object.keys(object(object(value, "Package metadata")[field] ?? {}, field))) referenced.add(name);
    }
    for (const pkg of workspaceSourceDigests ? workspace.packages.filter((p) => p.path && referenced.has(String(p.manifest.name))) : []) {
      const entries = await fileEntries(join(root, pkg.path), pkg.path);
      workspaceSources[pkg.path] = sha256(canonicalJSON(await mapFiles(entries, async (entry) => entry.type === "file" ? { path: entry.path, executable: entry.executable, digest: "source" in entry ? await hashFile(entry.source) : sha256(entry.content) } : entry)));
    }
  }
  const installPolicy = await readBunfig(root);
  return { npmCertificate: certificate ?? await npmCertificate(workspace?.directory ?? project.directory, validateCredentials), installPolicy, manifest, workspace, workspaceSources, lock, npmrc, registry: resolution.registry ?? "https://registry.npmjs.org", resolution, patches };
}

export function assertLockToolchain(plan: Pick<DependencyPlan, "lock">, toolchain: Toolchain): void {
  if (plan.lock?.lockfileVersion === 2 && !Bun.semver.satisfies(toolchain.version, ">=1.4.2")) throw new Error("bun.lock version 2 requires Bun >=1.4.2; select a compatible --bun-path");
}

/**
 * Bun filter values are patterns, not literal paths: `*` globs, a leading `!`
 * negates, and a trailing `...` selects a package's dependency relations, so a
 * member directory spelled with any of them would silently select the wrong
 * packages (or none, with only a warning). Only plain path segments are
 * filtered; anything else falls back to the full install.
 */
const plainPathSegment = /^[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*$/;

/** Only explicit workspace edges establish a guaranteed filtered install scope.
 * Ambiguous semver/catalog edges conservatively trigger the full-install fallback. */
export function bundleOutsideBuildScope(plan: DependencyPlan, targetPath: string, inputs: string[]): boolean {
  const members = plan.workspace?.packages ?? [];
  const included = new Set(["", targetPath]);
  const pending = members.filter((member) => included.has(member.path));
  for (const member of pending) {
    for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
      for (const [name, version] of Object.entries(object(member.manifest[field] ?? {}, field))) {
        if (typeof version !== "string" || !version.startsWith("workspace:")) continue;
        const dependency = members.find((candidate) => candidate.manifest.name === name);
        if (dependency && !included.has(dependency.path)) { included.add(dependency.path); pending.push(dependency); }
      }
    }
  }
  const owners = members.filter((member) => member.path).sort((a, b) => b.path.length - a.path.length);
  return inputs.some((input) => {
    const owner = owners.find((member) => input === member.path || input.startsWith(`${member.path}/`));
    return owner !== undefined && !included.has(owner.path);
  });
}

/**
 * Host build installs only need the bundled target's dependency subtree, so a
 * workspace member is installed with `--filter`. Bun also installs the root
 * package and every workspace package the target depends on, which is exactly
 * what the isolated linker exposes to the bundler; unrelated members and their
 * trees are skipped. Filters are paths so a member never has to be named.
 */
export function buildDependencyFilters(plan: DependencyPlan, targetPath: string): string[] | undefined {
  const path = targetPath.replace(/^\.?\/+|\/+$/g, "");
  if (!plan.workspace || !path || !plan.workspace.packages.some((pkg) => pkg.path === path)) return undefined;
  return path.split("/").every((segment) => plainPathSegment.test(segment)) ? [".", `./${path}`] : undefined;
}

export async function installDependencies(root: string, plan: DependencyPlan, toolchain: Toolchain, target?: Platform, cacheDirectory?: string, offline = false, filters?: string[]): Promise<void> {
  if (!plan.lock) return;
  assertLockToolchain(plan, toolchain);
  if (offline) throw new Error("Offline dependency installation is unavailable; prepare matching application/dependency caches while online");
  const concurrency = installConcurrency(plan.installPolicy ?? {});
  const config = join(root, OUTPUT_DIRECTORY, "install.toml");
  await mkdir(dirname(config), { recursive: true });
  await writeFile(config, installConfig(plan.installPolicy ?? {}));
  const home = join(root, OUTPUT_DIRECTORY, "install-home");
  await mkdir(join(home, "config"), { recursive: true, mode: 0o700 });
  const auth = join(root, ".npmrc");
  if (plan.npmrc) await writeFile(auth, plan.npmrc, { mode: 0o600 });
  const args = [toolchain.path, "install", "--frozen-lockfile", "--ignore-scripts", "--linker=isolated", "--backend=copyfile", "--no-progress", `--config=${config}`, `--registry=${plan.registry}`];
  if (concurrency !== undefined) args.push(`--network-concurrency=${concurrency}`);
  if (target) args.push("--production", "--os=linux", `--cpu=${target.architecture === "amd64" ? "x64" : "arm64"}`);
  else for (const filter of filters ?? []) args.push(`--filter=${filter}`);
  // Bun 1.4.4 filters optional packages by host libc even with --os/--cpu.
  // Retain both Linux variants for target-base validation and inactive-addon selection.
  if (target && Bun.semver.satisfies(toolchain.version, ">=1.4.4")) args.push("--libc=*");
  // Keep downloads outside node_modules even in the isolated installer environment.
  args.push(`--cache-dir=${cacheDirectory ?? join(root, OUTPUT_DIRECTORY, "install-cache")}`);
  const certificateFile = join(home, "npm-ca.pem");
  const originalLock = await readFile(join(root, "bun.lock"), "utf8");
  const originals = await Promise.all((plan.workspace?.packages.map((p) => p.path) ?? [""]).map(async (path) => ({ path: join(root, path, "package.json"), text: await readFile(join(root, path, "package.json"), "utf8") })));
  const network = installNetworkEnvironment();
  let installed = false;
  try {
    const extra = await validateInstallCertificates(network);
    if (plan.npmCertificate) {
      await writeFile(certificateFile, plan.npmCertificate.pem + "\n" + extra, { mode: 0o600, flag: "wx" });
      // Bun 1.3.11 also needs process-level trust for TLS inside CONNECT tunnels.
      network.NODE_EXTRA_CA_CERTS = certificateFile;
      args.push(`--cafile=${certificateFile}`);
    }
    for (let attempt = 1; ; attempt++) {
      const child = spawn(args, { cwd: root, env: {
        HOME: home, XDG_CONFIG_HOME: join(home, "config"), PATH: process.env.PATH ?? "", TZ: "UTC", LANG: "C", LC_ALL: "C", NODE_ENV: target ? "production" : "development",
        BUN_FEATURE_FLAG_DISABLE_NATIVE_DEPENDENCY_LINKER: "1", BUN_FEATURE_FLAG_DISABLE_IGNORE_SCRIPTS: "1",
        ...network,
      }, stdout: "pipe", stderr: "pipe" });
      const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
      throwIfCancelled();
      const mutationDiagnostic = (file: string) => new Error(`Frozen install changed ${file}${code === 0 ? "" : ` (installer exit ${code})${installerOutputTail(stderr, stdout, root, 20, installerCredentials(plan.npmrc))}`}`);
      if (await readFile(join(root, "bun.lock"), "utf8") !== originalLock) throw mutationDiagnostic("bun.lock");
      for (const original of originals) if (await readFile(original.path, "utf8") !== original.text) throw mutationDiagnostic("package.json");
      if (code === 0) break;
      const transient = code === 1 && transientInstallFailure(stdout, stderr);
      if (!transient || attempt === 3) {
        const hint = transient ? `; transient download failures persisted after ${attempt} attempts; check registry/proxy rate limits and lower install.networkConcurrency in bunfig.toml` : "";
        throw new Error(`Bun ${target ? "Linux production" : "build"} dependency install failed (exit ${code}); check the lock, registry access, and package availability${hint}${installerOutputTail(stderr, stdout, root, 20, installerCredentials(plan.npmrc))}`);
      }
      // Reuse verified downloads and Bun's resumable install tree. Frozen inputs
      // were checked above, including on failure; retries cannot accept mutations.
      await pause(attempt * 1000);
    }
    installed = true;
  } finally {
    const cleanup = () => Promise.all([rm(auth, { force: true }), rm(certificateFile, { force: true })]);
    if (installed) await cleanup(); else await cleanupAfterTasks(cleanup);
  }
}

/** Read ELF64 metadata without loading or executing a target binary. */
export async function inspectELF(path: string, platform: Platform): Promise<NativeBinary | undefined> {
  const file = await open(path, "r");
  try {
    const header = Buffer.alloc(64);
    const { bytesRead } = await file.read(header, 0, 64, 0);
    if (bytesRead < 4 || !header.subarray(0, 4).equals(ELF_MAGIC)) return;
    if (bytesRead < 64 || header[4] !== 2 || header[5] !== 1) throw new Error("Only little-endian ELF64 binaries are supported");
    const machine = header.readUInt16LE(18);
    if (machine !== elfMachine(platform)) throw new Error(`Native ELF architecture mismatch: ${path}`);
    const offset = Number(header.readBigUInt64LE(32)), count = header.readUInt16LE(56), size = header.readUInt16LE(54);
    if (!Number.isSafeInteger(offset) || size < 56 || count > 4096) throw new Error("Invalid ELF program headers");
    const fileSize = (await file.stat()).size;
    /** A file range must be expressible as safe integers and lie entirely inside the file. */
    const inFile = (start: number, length: number) => Number.isSafeInteger(start) && Number.isSafeInteger(length) && start >= 0 && length >= 0 && start + length <= fileSize;
    if (count && !inFile(offset, count * size)) throw new Error("Truncated ELF segment");
    const segments: { type: number; offset: number; address: number; size: number }[] = [];
    for (let i = 0; i < count; i++) {
      const bytes = Buffer.alloc(size);
      if ((await file.read(bytes, 0, size, offset + i * size)).bytesRead !== size) throw new Error("Truncated ELF segment");
      const segment = { type: bytes.readUInt32LE(0), offset: Number(bytes.readBigUInt64LE(8)), address: Number(bytes.readBigUInt64LE(16)), size: Number(bytes.readBigUInt64LE(32)) };
      // Only PT_LOAD and PT_DYNAMIC are read; both must describe file-backed bytes (p_filesz) inside the file.
      if ((segment.type === 1 || segment.type === 2) && (!inFile(segment.offset, segment.size) || !Number.isSafeInteger(segment.address) || !Number.isSafeInteger(segment.address + segment.size))) throw new Error(`Invalid ELF segment bounds: ${path}`);
      segments.push(segment);
    }
    const dynamic = segments.find((s) => s.type === 2);
    const needed: number[] = [], rpath: number[] = [], runpath: number[] = [];
    let strings = 0, stringSize = 0;
    if (dynamic) {
      if (dynamic.size > nativeLimits.dynamicTags * 16) throw new Error("ELF dynamic table is too large");
      const bytes = Buffer.alloc(dynamic.size);
      if ((await file.read(bytes, 0, bytes.length, dynamic.offset)).bytesRead !== bytes.length) throw new Error("Truncated ELF dynamic table");
      for (let i = 0; i + 16 <= bytes.length; i += 16) {
        const tag = Number(bytes.readBigInt64LE(i)), value = Number(bytes.readBigUInt64LE(i + 8));
        if (tag === 0) break;
        if (tag === 1) needed.push(value);
        if (tag === 5) strings = value;
        if (tag === 10) stringSize = value;
        if (tag === 15) rpath.push(value);
        if (tag === 29) runpath.push(value);
      }
    }
    const names: string[] = [];
    let search: string[] | undefined;
    // A string table is read for NEEDED as before; RUNPATH/RPATH alone never makes an otherwise accepted file fail.
    const tableValid = Number.isSafeInteger(strings) && Number.isSafeInteger(stringSize) && stringSize > 0 && stringSize <= nativeLimits.stringTable;
    // The whole string table, not only its start, must lie inside one file-backed PT_LOAD segment.
    const segment = tableValid ? segments.find((s) => s.type === 1 && strings >= s.address && strings + stringSize <= s.address + s.size) : undefined;
    if (needed.length && !segment) throw new Error("Invalid ELF string table");
    if (segment && (needed.length || rpath.length || runpath.length)) {
      const bytes = Buffer.alloc(stringSize);
      if ((await file.read(bytes, 0, bytes.length, segment.offset + strings - segment.address)).bytesRead !== bytes.length) throw new Error("Truncated ELF string table");
      // Resolve NEEDED offsets in ascending order, reusing the previous terminator, so the scan stays linear in the table.
      const terminators = new Map<number, number>();
      let terminator = -1;
      for (const start of [...new Set(needed)].sort((a, b) => a - b)) {
        if (!Number.isSafeInteger(start) || start < 0 || start >= bytes.length) throw new Error("Invalid ELF dependency name");
        if (terminator < start) terminator = bytes.indexOf(0, start);
        if (terminator < 0) throw new Error("Invalid ELF dependency name");
        terminators.set(start, terminator);
      }
      for (const start of needed) names.push(bytes.subarray(start, terminators.get(start)).toString());
      // The GNU loader ignores DT_RPATH when DT_RUNPATH is present. More than one tag of a kind is ambiguous, and an
      // invalid, unterminated or over-limit value is not consulted (see nativeLimits); the advisory keeps its base-only status.
      const value = runpath.length ? runpath.length === 1 ? runpath[0] : undefined : rpath.length === 1 ? rpath[0] : undefined;
      if (value !== undefined && Number.isSafeInteger(value) && value >= 0 && value < bytes.length) {
        const end = bytes.subarray(value, value + nativeLimits.runpathBytes + 1).indexOf(0);
        // Fatal decoding: replacement characters could otherwise match a packaged directory literally named U+FFFD.
        if (end >= 0) try { search = runpathEntries(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(value, value + end))); } catch { search = undefined; }
      }
    }
    return { path, architecture: platform.architecture, needed: [...new Set(names)].sort(), ...(search?.length ? { runpath: search } : {}) };
  } finally { await file.close(); }
}

export async function runtimeEntries(root: string, prefix: string, platform: Platform, prepared = false, allowedScripts: string[] = []): Promise<{ entries: TarEntry[]; inventory: InventoryEntry[]; native: NativeBinary[]; omitted: OmittedAddon[] }> {
  const modules = await realpath(join(root, "node_modules"));
  const entries: TarEntry[] = [];
  const inventory: InventoryEntry[] = [];
  const native: NativeBinary[] = [];
  const ledger = new AddonLedger(platform, modules);
  async function walk(path: string) {
    const file = join(modules, path);
    const info = await lstat(file);
    const destination = `${prefix}/node_modules${path ? `/${path}` : ""}`;
    archivePath(destination);
    if (info.isSymbolicLink()) {
      const original = await readlink(file);
      const target = await realpath(file);
      const local = relative(modules, target);
      if (local === ".." || local.startsWith("../") || isAbsolute(local)) throw new Error(`Dependency symlink escapes node_modules: ${path}`);
      if (!await includeRuntimeLink(file, path, target, platform, ledger)) return;
      entries.push({ type: "symlink", path: destination, target: isAbsolute(original) ? relative(dirname(file), target) : original });
    } else if (info.isDirectory()) {
      entries.push({ type: "directory", path: destination });
      for (const child of (await readdir(file)).sort()) await walk(path ? `${path}/${child}` : child);
    } else if (info.isFile()) {
      if (path.endsWith("/package.json")) {
        const pkg = object(JSON.parse(await readFile(file, "utf8")), "Dependency package.json");
        if (typeof pkg.name === "string" && typeof pkg.version === "string") {
          inventory.push({ path: dirname(path), name: pkg.name, version: pkg.version, license: packageLicense(pkg.license) });
          if (!prepared) {
            const hooks = ignoredInstallScripts(pkg, allowedScripts);
            if (hooks.length) inventory[inventory.length - 1]!.ignoredInstallScripts = hooks;
          }
        }
      }
      const elf = await inspectRuntimeFile(file, path, platform, ledger);
      if (elf === null) return;
      if (elf) native.push({ ...elf, path: destination });
      entries.push({ type: "file", path: destination, source: file, size: info.size, executable: Boolean(info.mode & 0o111) });
    } else throw new Error(`Unsupported dependency file type: ${path}`);
  }
  await walk("");
  return { entries, inventory, native, omitted: ledger.finish() };
}

export function dependencyInputs(plan: DependencyPlan, toolchain: Toolchain, platform: Platform, base: string, project: Project): Record<string, unknown> {
  // Production strategy fingerprints all manifests/lock. Workspace source bytes
  // are included only when the package can appear in the installed runtime tree;
  // the closure path narrows that further through `closureSources`, because a target's
  // own files are its application layer rather than closure bytes.
  const fields = [...dependencyFields, "peerDependenciesMeta", "overrides", "resolutions", "patchedDependencies", "trustedDependencies", "name", "version", "os", "cpu"];
  const relevant = (manifest: Record<string, unknown>) => Object.fromEntries(fields.filter((key) => manifest[key] !== undefined).map((key) => [key, manifest[key]]));
  const manifests = plan.workspace ? Object.fromEntries(plan.workspace.packages.map((pkg) => [pkg.path, relevant(pkg.manifest)])) : relevant(plan.manifest);
  const definitions = catalogs(plan.manifest);
  const installPolicy = resolutionPolicy(plan.installPolicy ?? {});
  return { ...(project.runtimeKind === "node" ? { runtimeKind: "node", runtimePath: project.bunPath, nodeVersion: project.nodeVersion } : {}), nativeAddonPolicy: "target-elf-v1", ...(Bun.semver.satisfies(toolchain.version, ">=1.4.4") ? { installLibc: "*" } : {}), manifests, ...(Object.keys(installPolicy).length ? { installPolicy } : {}), ...(Object.keys(definitions.catalog).length || Object.keys(definitions.catalogs).length ? { catalogs: definitions } : {}), workspaceSources: plan.workspaceSources, targetPath: project.targetPath || undefined, layout: plan.workspace ? "workspace-v2" : "standalone-v2", lock: plan.lock, patches: plan.patches, resolution: plan.resolution, registry: plan.registry, toolchain: { version: toolchain.version, revision: toolchain.revision }, platform, base, libc: project.runtimeLibc, strategy: "production", linker: "isolated", scripts: false, ...(project.allowIgnoredScripts?.length ? { allowIgnoredScripts: project.allowIgnoredScripts } : {}), external: project.external };
}
