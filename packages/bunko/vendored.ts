import { createReadStream } from "node:fs";
import { lstat, open, readFile } from "node:fs/promises";
import { isAbsolute, join, posix } from "node:path";
import { canonicalJSON, object, sha256 } from "../oci/digest.ts";
import { archivePath, type TarEntry } from "../oci/tar.ts";
import type { Digest, Platform } from "../oci/types.ts";
import { AddonLedger, classifyAddon, inspectELF, type DependencyPlan, type InventoryEntry, type NativeBinary, type OmittedAddon } from "./deps.ts";
import { packageLicense } from "./inventory.ts";
import type { Libc } from "./libc.ts";
import type { Project } from "./config.ts";

/**
 * `depsSource: "vendored"` packages a host-built node_modules tree as supplied. This module owns
 * what is specific to that input policy: the capture record of the frozen snapshot, symlink
 * resolution, the dependency private-key scan, the per-platform package filter and the
 * nativeRequired resolution check. The pipeline calls it through thin hooks.
 */

/** The prepared-artifact bounds: a capture larger than this is rejected rather than packaged. */
export const vendoredLimits = { entries: 200_000, bytes: 2 * 1024 * 1024 * 1024 };
/** Enters the deps layer cache key; bump when filtering or entry identity changes. */
export const vendoredPolicy = "vendored-deps-v1";
/** Enters the application layer cache key of vendored targets. */
export const vendoredApplicationFormat = "application-vendored-v1";
export const vendoredOriginLabel = "org.bunko.dependencies.origin";

/** Root install inputs a vendored capture omits: nothing installs, so they are neither read nor packaged. */
export const vendoredInstallInputs = ["bun.lock", "bunfig.toml"];

/** Every path below a `node_modules` segment is dependency input; everything else is first-party application input. */
export function dependencyPath(path: string): boolean { return path.split("/").includes("node_modules"); }

export interface CapturedEntry { type: "file" | "directory" | "symlink"; digest?: Digest; executable?: boolean; size?: number; link?: string; target?: string }
export interface DanglingLink { path: string; target: string }

/** Counts every captured entry and file byte; throws once either bound is exceeded. */
export class CaptureBudget {
  entries = 0; bytes = 0;
  constructor(readonly limits: { entries: number; bytes: number } = vendoredLimits) {}
  add(size = 0): void {
    this.entries++; this.bytes += size;
    if (this.entries > this.limits.entries) throw new Error(`Vendored snapshot exceeds ${this.limits.entries} entries; trim the dependency tree or exclude unused paths with .bunkoignore`);
    if (this.bytes > this.limits.bytes) throw new Error(`Vendored snapshot exceeds ${this.limits.bytes} bytes of file content; trim the dependency tree or exclude unused paths with .bunkoignore`);
  }
}

/** The frozen capture of a vendored snapshot: every packaged path with its content identity and resolved link targets. */
export class VendoredCapture {
  readonly entries = new Map<string, CapturedEntry>();
  readonly dangling: DanglingLink[] = [];
  readonly budget: CaptureBudget;
  constructor(limits?: { entries: number; bytes: number }) { this.budget = new CaptureBudget(limits); }
  /** Uncaptured ancestor directories of captured dependency entries. */
  readonly implicit = new Set<string>();
  implicitEntry(path: string): CapturedEntry | undefined { return this.implicit.has(path) ? { type: "directory" } : undefined; }
  /** Counts a file against the bounds before it is copied; {@link add} then records it without counting it again. */
  reserve(size: number): void { this.budget.add(size); }
  add(path: string, entry: CapturedEntry): void { if (entry.type !== "file") this.budget.add(); this.entries.set(path, entry); }

  /**
   * Resolves every recorded link component by component through the captured tree, never through
   * the host filesystem, and stores the fully resolved root-relative target. Links that cannot be
   * packaged fail with the rule they break; a dangling hoist link inside node_modules is dropped.
   */
  async resolve(root: string): Promise<void> {
    // The manifest rule runs before dangling links are dropped, so a package cannot lose its manifest silently.
    for (const [path, entry] of this.entries) {
      const directory = posix.dirname(path);
      if (posix.basename(path) !== "package.json" || entry.type === "file" || !dependencyPath(directory) || !packagePosition(directory) || this.entries.get(directory)?.type !== "directory") continue;
      if (entry.type === "symlink") throw new Error(`Symlinked package.json at a vendored package position: ${path}; replace the link with the file`);
      throw new Error(`A directory occupies package.json at a vendored package position: ${path}`);
    }
    // Ancestors of captured dependency entries that are not captured themselves (a Git-ignored .next above a
    // traced node_modules) are directories for link resolution and lookup only; they never enter a layer.
    for (const path of this.entries.keys()) if (dependencyPath(path)) for (let parent = posix.dirname(path); parent !== "." && !this.entries.has(parent); parent = posix.dirname(parent)) this.implicit.add(parent);
    const links = [...this.entries].filter(([, entry]) => entry.type === "symlink");
    for (const [path, entry] of links) {
      const result = this.follow(path, root);
      if (result.missing !== undefined) {
        const lexical = result.missing;
        // Only absence counts as dangling; any other failure to inspect the host path is an error.
        const present = await lstat(join(root, result.first!)).then(() => true, (error: NodeJS.ErrnoException) => { if (error.code === "ENOENT" || error.code === "ENOTDIR") return false; throw error; });
        if (present) throw new Error(`Vendored dependency link targets a path removed by an exclusion or filter: ${path} -> ${lexical}`);
        if (!dependencyPath(lexical)) throw new Error(`Vendored dependency link targets a path outside node_modules: ${path} -> ${lexical}; workspace package links are not supported, copy the package output into node_modules`);
        this.dangling.push({ path, target: lexical });
        continue;
      }
      if (!dependencyPath(result.path!)) throw new Error(`Vendored dependency link targets a path outside node_modules: ${path} -> ${result.path || "."}; workspace package links are not supported, copy the package output into node_modules`);
      entry.target = result.path!;
    }
    // Removed only after every link is resolved, so a link routed through a dangling one is itself reported as dangling.
    for (const link of this.dangling) this.entries.delete(link.path);
    this.dangling.sort((a, b) => order(a.path, b.path));
  }

  /** Resolve one link; `missing` is the lexical root-relative path when a component is absent from the capture. */
  private follow(link: string, root: string): { path?: string; missing?: string; first?: string } {
    const outside = () => new Error(`Vendored dependency link is not self-contained: ${link} points outside the input root`);
    // An absolute host target is accepted only when it names a path inside the root; it is never copied verbatim.
    // The root prefix is matched literally, component by component, and never normalized: `..` in
    // the remainder is resolved physically against the capture, as the host kernel would resolve it.
    // A trailing slash or `.` survives as a final `.` component, which requires a directory.
    const prefix = root.split("/").filter(Boolean);
    const local = (target: string) => {
      if (!isAbsolute(target)) return target;
      const parts = target.split("/").filter(Boolean);
      if (parts.length < prefix.length || prefix.some((part, index) => parts[index] !== part)) throw outside();
      return [...parts.slice(prefix.length), ...target.endsWith("/") ? ["."] : []].join("/");
    };
    const start = this.entries.get(link)!.link!;
    // The spelling of the target must stay inside the root lexically too, even where a deeper directory link would bring it back physically.
    const spelled = isAbsolute(start) || posix.dirname(link) === "." ? [] : posix.dirname(link).split("/");
    for (const part of local(start).split("/")) {
      if (part === "..") { if (!spelled.length) throw outside(); spelled.pop(); }
      else if (part && part !== ".") spelled.push(part);
    }
    let stack = isAbsolute(start) || posix.dirname(link) === "." ? [] : posix.dirname(link).split("/");
    const queue = local(start).split("/");
    let hops = 0;
    while (queue.length) {
      const part = queue.shift()!;
      if (!part || part === ".") {
        if (stack.length && this.entries.get(stack.join("/"))?.type === "file") throw new Error(`Vendored dependency link traverses a file as a directory: ${link} -> ${start}`);
        continue;
      }
      if (part === "..") { if (!stack.length) throw outside(); stack.pop(); continue; }
      const candidate = [...stack, part].join("/"), entry = this.entries.get(candidate) ?? this.implicitEntry(candidate);
      if (!entry) {
        const lexical: string[] = [...stack, part];
        for (const rest of queue) { if (!rest || rest === ".") continue; if (rest === "..") { if (!lexical.length) throw outside(); lexical.pop(); } else lexical.push(rest); }
        return { missing: lexical.join("/"), first: candidate };
      }
      if (entry.type === "file" && queue.length) throw new Error(`Vendored dependency link traverses a file as a directory: ${link} -> ${start}`);
      if (entry.type === "symlink") {
        if (++hops > 40) throw new Error(`Cyclic vendored dependency link: ${link}`);
        if (isAbsolute(entry.link!)) stack = [];
        queue.unshift(...local(entry.link!).split("/"));
        continue;
      }
      stack.push(part);
    }
    return { path: stack.join("/") };
  }

  /** Records entering the audit snapshot digest, in path order. */
  records(): { path: string; type: string; digest?: Digest; executable?: boolean; target?: string }[] {
    return [...this.entries].sort(([a], [b]) => order(a, b)).map(([path, entry]) => entry.type === "file" ? { path, type: "file", digest: entry.digest, executable: entry.executable }
      : entry.type === "symlink" ? { path, type: "symlink", target: entry.target } : { path, type: "directory" });
  }

  /** Identity of the first-party application input alone, so a dependency change does not invalidate the application layer. */
  applicationDigest(): Digest { return this.application ??= sha256(canonicalJSON({ format: vendoredApplicationFormat, records: this.records().filter((record) => !dependencyPath(record.path)) })); }
  private application?: Digest;

  /** First-party snapshot entries for the application layer, read from the frozen snapshot copy. */
  applicationEntries(root: string, prefix: string): TarEntry[] {
    return [...this.entries].filter(([path]) => !dependencyPath(path)).sort(([a], [b]) => order(a, b)).map(([path, entry]): TarEntry => {
      if (entry.type === "symlink") throw new Error(`Source symlinks are not supported outside node_modules: ${path}`);
      return entry.type === "directory" ? { type: "directory", path: `${prefix}/${path}` } : { type: "file", path: `${prefix}/${path}`, source: join(root, path), size: entry.size!, executable: entry.executable };
    });
  }
}

const order = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));

/** A dependency-input plan that installs nothing and reads no lock or npm configuration. */
export function vendoredPlan(project: Project): DependencyPlan {
  return { manifest: object(JSON.parse(project.manifestText), "package.json"), registry: "https://registry.npmjs.org", resolution: {}, patches: {} };
}

const openssh = Buffer.from("openssh-key-v1\0", "latin1");
/** Bounds the stored non-whitespace body of one candidate block; a complete block beyond it fails conservatively. */
export const privateKeyBodyLimit = 64 * 1024;
const beginMarker = /^-----BEGIN ((?:RSA |EC |DSA |ENCRYPTED |OPENSSH )?)PRIVATE KEY-----/;
const endMarker = /^-----END ((?:RSA |EC |DSA |ENCRYPTED |OPENSSH )?)PRIVATE KEY-----/;
/** Longer than any marker, so a marker split across chunks is always seen whole after carrying this much. */
const markerSpan = 64;

/**
 * Whether a normalized PEM body is structurally key material: optional RFC 1421 headers, then valid
 * base64 whose decoded bytes start with a DER SEQUENCE, or the OpenSSH identifier. Nothing is decrypted.
 */
export function privateKeyBody(label: string, body: string): boolean {
  const lines = body.replace(/\\r\\n|\\n|\\r/g, "\n").split(/\r?\n|\r/).map((line) => line.trim());
  const headers = lines.filter((line) => /^(?:Proc-Type|DEK-Info):/.test(line));
  const content = lines.filter((line) => !headers.includes(line)).join("").replace(/\s+/g, "");
  if (!content || content.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(content)) return false;
  // A legacy encrypted body is ciphertext, so its RFC 1421 encryption headers stand in for the DER tag.
  if (headers.some((line) => /^Proc-Type:\s*4,\s*ENCRYPTED$/.test(line)) && headers.some((line) => line.startsWith("DEK-Info:"))) return true;
  const bytes = Buffer.from(content, "base64");
  return label === "OPENSSH " ? bytes.subarray(0, openssh.length).equals(openssh) : bytes[0] === 0x30;
}

/**
 * Streaming private-key block parser. State carries across chunks: after a BEGIN marker the body is
 * accumulated without whitespace (line breaks, CRLF and the literal backslash-n / backslash-r escapes of
 * JSON or source strings collapse to one separator) up to {@link privateKeyBodyLimit}. A matching END
 * marker completes the block; a new BEGIN restarts the candidate, a different END abandons it, and a
 * complete block whose body exceeded the limit is reported as a key without validation.
 */
export class PrivateKeyScanner {
  private carry = "";
  private label: string | undefined;
  private body = "";
  private stored = 0;
  private overflow = false;
  private escape = false;
  private shared = 0;

  /** Feeds one chunk; returns true once a complete private-key block has been seen. */
  write(chunk: string, final = false): boolean {
    const text = this.carry + chunk;
    // Text before `shared` is the closing hyphens of a matched marker: re-examined as the start of the
    // next marker (markers may share delimiter hyphens), but never part of a key body.
    let shared = this.shared;
    this.carry = ""; this.shared = 0;
    const keep = (from: number) => { this.carry = text.slice(from); this.shared = Math.max(0, shared - from); return false; };
    const body = (from: number, to: number) => { if (to > Math.max(from, shared)) this.feed(text.slice(Math.max(from, shared), to)); };
    const matched = (index: number, length: number) => { shared = index + length; return index + length - 5; };
    let position = 0;
    while (position < text.length) {
      if (this.label === undefined) {
        const index = text.indexOf("-----BEGIN ", position);
        if (index < 0) return final ? false : keep(Math.max(position, text.length - markerSpan));
        if (!final && text.length - index < markerSpan) return keep(index);
        const marker = beginMarker.exec(text.slice(index, index + markerSpan));
        if (marker) this.start(marker[1]!);
        position = marker ? matched(index, marker[0].length) : index + 1;
        continue;
      }
      const index = text.indexOf("-----", position);
      if (index < 0) {
        const stop = final ? text.length : Math.max(position, text.length - markerSpan);
        body(position, stop);
        return final ? false : keep(stop);
      }
      body(position, index);
      if (!final && text.length - index < markerSpan) return keep(index);
      const window = text.slice(index, index + markerSpan), end = endMarker.exec(window), begin = end ? undefined : beginMarker.exec(window);
      if (end) {
        const label = this.label;
        this.label = undefined;
        if (end[1] === label && (this.overflow || privateKeyBody(label, this.body))) return true;
        position = matched(index, end[0].length);
      } else if (begin) { this.start(begin[1]!); position = matched(index, begin[0].length); }
      // Consume one hyphen only, so a marker that starts inside a longer run of hyphens is still found.
      else { if (index >= shared) this.feed("-"); position = index + 1; }
    }
    return false;
  }

  private start(label: string) { this.label = label; this.body = ""; this.stored = 0; this.overflow = false; this.escape = false; }

  private separator() { if (!this.overflow && this.body && !this.body.endsWith("\n")) this.body += "\n"; }

  private feed(text: string) {
    for (const character of text) {
      if (this.escape) {
        this.escape = false;
        if (character === "n" || character === "r") { this.separator(); continue; }
        this.append("\\");
      }
      if (character === "\\") this.escape = true;
      else if (character === "\n" || character === "\r") this.separator();
      else if (character !== " " && character !== "\t" && character !== "\f" && character !== "\v") this.append(character);
    }
  }

  private append(character: string) {
    if (this.overflow) return;
    if (++this.stored > privateKeyBodyLimit) { this.overflow = true; this.body = ""; return; }
    this.body += character;
  }
}

/** Libraries that parse PEM ship the bare marker as a literal, so only a complete, well-formed key block fails a dependency file. */
export async function assertNoDependencyPrivateKey(file: string, path: string): Promise<void> {
  const scanner = new PrivateKeyScanner();
  let found = false;
  for await (const chunk of createReadStream(file, { highWaterMark: 64 * 1024 })) if (!found) found = scanner.write(Buffer.from(chunk).toString("latin1"));
  if (found || scanner.write("", true)) throw new Error(`Private key in vendored dependency input: ${path}; remove the key material or exclude the file with .bunkoignore`);
}

/** `fat-unsupported`: a fat Mach-O header whose architecture table is too large to validate. */
export type BinaryFormat = "elf" | "mach-o" | "pe" | "fat-unsupported";

/** Recognizes executable formats by structure, including PE files that do not use a `.node` suffix. */
export async function binaryFormat(path: string): Promise<BinaryFormat | undefined> {
  const file = await open(path, "r");
  try {
    const size = (await file.stat()).size;
    const header = Buffer.alloc(64);
    const { bytesRead } = await file.read(header, 0, 64, 0);
    if (bytesRead < 4) return;
    if (header[0] === 0x7f && header.subarray(1, 4).toString("latin1") === "ELF") return "elf";
    const magic = header.readUInt32BE(0);
    if ([0xfeedface, 0xcefaedfe, 0xfeedfacf, 0xcffaedfe].includes(magic)) return "mach-o";
    // Fat Mach-O headers are big-endian; 0xcafebabe is also the Java class file magic, so the
    // architecture table must parse and every slice must lie inside the file.
    if (magic === 0xcafebabe || magic === 0xcafebabf) {
      const wide = magic === 0xcafebabf, count = bytesRead >= 8 ? header.readUInt32BE(4) : 0, entry = wide ? 32 : 20;
      // A table that fits the file but exceeds the bound is not validated, and is not silently treated as data either.
      if (count > 4096 && 8 + count * entry <= size) return "fat-unsupported";
      if (count && 8 + count * entry <= size) {
        const table = Buffer.alloc(count * entry);
        if ((await file.read(table, 0, table.length, 8)).bytesRead === table.length) {
          let valid = true;
          for (let index = 0; index < count && valid; index++) {
            const base = index * entry;
            const offset = wide ? Number(table.readBigUInt64BE(base + 8)) : table.readUInt32BE(base + 8);
            const length = wide ? Number(table.readBigUInt64BE(base + 16)) : table.readUInt32BE(base + 12);
            valid = offset >= 8 + count * entry && length > 0 && offset + length <= size;
          }
          if (valid) return "mach-o";
        }
      }
    }
    if (bytesRead >= 64 && header.subarray(0, 2).toString("latin1") === "MZ") {
      const offset = header.readUInt32LE(0x3c), signature = Buffer.alloc(4);
      if (offset >= 64 && offset + 4 <= size && (await file.read(signature, 0, 4, offset)).bytesRead === 4 && signature.equals(Buffer.from("PE\0\0", "latin1"))) return "pe";
    }
  } finally { await file.close(); }
}

const npmCpu = (platform: Platform) => platform.architecture === "amd64" ? "x64" : platform.architecture;

/** npm-install-checks semantics: a matching negation excludes; otherwise any positive match, or a list of negations only, includes. */
export function npmListAllows(value: string, declared: unknown): boolean {
  const list = typeof declared === "string" ? [declared] : Array.isArray(declared) ? declared.filter((item): item is string => typeof item === "string") : [];
  if (!list.length || list.length === 1 && list[0] === "any") return true;
  let matched = false, negated = 0;
  for (const item of list) {
    if (item.startsWith("!")) { if (item.slice(1) === value) return false; negated++; }
    else if (item === value) matched = true;
  }
  return matched || negated === list.length;
}

/** The first platform field of a manifest that excludes the target, if any. */
export type PlatformFields = Partial<Record<"os" | "cpu" | "libc", string[]>>;

/** The validated `os`/`cpu`/`libc` declaration of a package; anything but a string or an array of strings is an error. */
export function platformFields(manifest: Record<string, unknown>, path: string): PlatformFields {
  const fields: PlatformFields = {};
  for (const field of ["os", "cpu", "libc"] as const) {
    const value = manifest[field];
    if (value === undefined) continue;
    if (typeof value === "string") fields[field] = [value];
    else if (Array.isArray(value) && value.every((item) => typeof item === "string")) fields[field] = value;
    else throw new Error(`Invalid ${field} in vendored package ${path}: expected a string or an array of strings`);
  }
  return fields;
}

export function platformExclusion(manifest: Record<string, unknown>, platform: Platform, libc: Libc): { reason: "os" | "cpu" | "libc"; declared: string[] } | undefined {
  const values = { os: platform.os, cpu: npmCpu(platform), libc } as const;
  for (const field of ["os", "cpu", "libc"] as const) {
    const declared = manifest[field];
    if (declared === undefined) continue;
    if (!npmListAllows(values[field], declared)) return { reason: field, declared: (typeof declared === "string" ? [declared] : Array.isArray(declared) ? declared : []).map(String) };
  }
}

/** Whether a validated declaration restricts any platform; an empty list or `any` does not, matching {@link npmListAllows}. */
const constrained = (fields: PlatformFields) => Object.values(fields).some((list) => list.length && !(list.length === 1 && list[0] === "any"));

/** Fails a Mach-O, Windows PE, unvalidated fat or foreign ELF file; true for an ELF file of the target platform. */
async function platformBinary(file: string, path: string, platform: Platform, where: string): Promise<boolean> {
  const format = await binaryFormat(file);
  if (format === "fat-unsupported") throw new Error(`Unsupported binary in ${where}: ${path} (fat Mach-O header with more than 4096 architectures); exclude it with .bunkoignore`);
  if (format === "mach-o" || format === "pe") throw new Error(`Foreign-platform binary in ${where}: ${path} (${format === "pe" ? "Windows PE" : "Mach-O"}); exclude it with .bunkoignore or prepare a Linux tree`);
  if (format !== "elf") return false;
  const header = Buffer.alloc(20), handle = await open(file, "r");
  try { await handle.read(header, 0, 20, 0); } finally { await handle.close(); }
  if (header[4] !== 2 || header[5] !== 1 || ![0, 3].includes(header[7]!) || header.readUInt16LE(18) !== (platform.architecture === "amd64" ? 62 : 183)) throw new Error(`Foreign-platform binary in ${where}: ${path} (ELF for another architecture or system); exclude it with .bunkoignore or prepare a ${platform.os}/${platform.architecture} tree`);
  return true;
}

/** A package position: a directory directly inside node_modules, or inside a scope directory there. */
export function packagePosition(path: string): boolean {
  const parts = path.split("/");
  // `node_modules/@scope` is a scope container, not a package; its packages are one level below.
  if (parts.at(-2) === "node_modules") return !parts.at(-1)!.startsWith("@");
  return parts.at(-2)?.startsWith("@") === true && parts.at(-3) === "node_modules";
}

export interface OmittedPackage { path: string; name: string; version?: string; reason: "os" | "cpu" | "libc"; declared: string[]; constrained: true }
/** `omitted-target`: the link's target was removed by the platform filter's directory pruning (for example an emptied prebuild directory). */
export interface OmittedLink { path: string; target: string; reason: "omitted-package" | "omitted-addon" | "omitted-target" }
export interface NativeInstance { name: string; version?: string; path: string; resolved: string[] }
export interface VendoredPlatformReport {
  omittedPackages: OmittedPackage[]; omittedLinks: OmittedLink[]; omittedAddons: OmittedAddon[];
  nativeRequired: { status: "resolved" | "unchecked"; declared: string[]; instances: NativeInstance[] };
}

/**
 * Plans one platform's deps layer from the frozen capture: omits packages whose `os`/`cpu`/`libc`
 * exclude the target with the links that point at them, rejects remaining foreign-platform
 * binaries (keeping the existing per-package `.node` selection), checks nativeRequired resolution
 * and returns the entries, their identity and the self-reported inventory. Runs on every build.
 */
export async function vendoredDependencies(capture: VendoredCapture, root: string, prefix: string, platform: Platform, libc: Libc, nativeRequired: string[] = []) {
  const manifests = new Map<string, Record<string, unknown>>();
  // Validated once per package position; filtering and nativeRequired evidence read the same declaration.
  const fields = new Map<string, PlatformFields>();
  for (const [path, entry] of capture.entries) {
    // Linked or directory manifests at package positions were rejected by the capture.
    if (entry.type !== "file" || !path.endsWith("/package.json")) continue;
    const directory = posix.dirname(path);
    if (!dependencyPath(directory) || !packagePosition(directory) || capture.entries.get(directory)?.type !== "directory") continue;
    let manifest: Record<string, unknown>;
    try { manifest = object(JSON.parse(await readFile(join(root, path), "utf8")), "package.json"); }
    catch (error) { throw new Error(`Invalid package.json at a vendored package position: ${path} (${error instanceof Error ? error.message : "unreadable"})`); }
    // Platform fields are validated for every manifest at a package position; only named ones enter the plan and inventory.
    const declared = platformFields(manifest, path);
    if (typeof manifest.name === "string" && manifest.name) { manifests.set(directory, manifest); fields.set(directory, declared); }
  }
  const omittedPackages: OmittedPackage[] = [], omittedRoots = new Set<string>();
  /** Whether `path` is an omitted root or below one, by exact `/`-delimited ancestor lookup (so `foo` never covers `foobar`). */
  const within = (path: string) => { for (let index = path.length; index > 0; index = path.lastIndexOf("/", index - 1)) if (omittedRoots.has(path.slice(0, index))) return true; return false; };
  for (const [path, manifest] of [...manifests].sort(([a], [b]) => order(a, b))) {
    const excluded = platformExclusion(fields.get(path)!, platform, libc);
    if (excluded && !within(path)) { omittedPackages.push({ path, name: manifest.name as string, ...(typeof manifest.version === "string" ? { version: manifest.version } : {}), ...excluded, constrained: true }); omittedRoots.add(path); }
  }
  const retained = new Map([...capture.entries].filter(([path]) => dependencyPath(path) && !within(path)));
  const omittedLinks: OmittedLink[] = [];
  for (const [path, entry] of retained) if (entry.type === "symlink" && within(entry.target!)) { retained.delete(path); omittedLinks.push({ path, target: entry.target!, reason: "omitted-package" }); }

  // Addons belong to the enclosing package position, so a named package.json inside a prebuild directory does not start a separate owner.
  const ledger = new AddonLedger(platform, root, (path) => {
    for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) if (dependencyPath(parent) && packagePosition(parent)) return parent;
    return posix.dirname(path);
  }), native: NativeBinary[] = [], omittedFiles = new Set<string>(), addons = new Map<string, OmittedAddon["reason"] | undefined>();
  for (const [path, entry] of [...retained].sort(([a], [b]) => order(a, b))) {
    if (entry.type !== "file") continue;
    const file = join(root, path), destination = `${prefix}/${path}`;
    if (path.endsWith(".node")) {
      const addon = await classifyAddon(file, platform);
      addons.set(path, addon.omit);
      if (addon.omit) { await ledger.omit(file, path, addon.omit); omittedFiles.add(path); retained.delete(path); continue; }
      await ledger.keep(file, path);
      if (addon.elf) native.push({ ...addon.elf, path: destination });
      continue;
    }
    if (await platformBinary(file, path, platform, "vendored dependencies")) {
      const elf = await inspectELF(file, platform);
      if (elf) native.push({ ...elf, path: destination });
    }
  }
  // First-party files of a vendored target come from the same host build; a foreign binary there fails (nothing is omitted).
  for (const [path, entry] of [...capture.entries].sort(([a], [b]) => order(a, b))) if (entry.type === "file" && !dependencyPath(path)) await platformBinary(join(root, path), path, platform, "the vendored application input");
  // An addon link (the link or its target named *.node, as for installed trees) counts for the package that
  // owns the link, classified by its canonical target, so a package whose only addon links to another
  // package's foreign build fails like one shipping that build. A target not named *.node was already
  // checked as a binary, so a foreign one never reaches here.
  for (const [path, entry] of [...retained].sort(([a], [b]) => order(a, b))) {
    if (entry.type !== "symlink" || (!path.endsWith(".node") && !entry.target!.endsWith(".node"))) continue;
    if (!omittedFiles.has(entry.target!) && retained.get(entry.target!)?.type !== "file") continue;
    const reason = addons.has(entry.target!) ? addons.get(entry.target!) : (await classifyAddon(join(root, entry.target!), platform)).omit;
    if (reason) await ledger.omit(join(root, path), path, reason); else await ledger.keep(join(root, path), path);
  }
  // A link's omission is reported once, in omittedLinks; the ledger still names it when the owning package fails.
  const omittedAddons = ledger.finish().filter((item) => retained.get(item.path)?.type !== "symlink");
  for (const [path, entry] of retained) if (entry.type === "symlink" && omittedFiles.has(entry.target!)) { retained.delete(path); omittedLinks.push({ path, target: entry.target!, reason: "omitted-addon" }); }
  omittedLinks.sort((a, b) => order(a.path, b.path));
  // Directories emptied only by omissions go too, so a package for another platform leaves no trace in the layer.
  // Pruning can remove a directory a link points at, and dropping that link can empty another directory,
  // so links are revalidated and directories pruned until nothing changes.
  const parents = new Set([...capture.entries.keys()].map((path) => posix.dirname(path)));
  for (let changed = true; changed;) {
    changed = false;
    const live = new Set<string>();
    for (const path of [...retained.keys()].sort((a, b) => b.split("/").length - a.split("/").length)) {
      if (retained.get(path)!.type === "directory" && parents.has(path) && !live.has(path)) { retained.delete(path); changed = true; continue; }
      live.add(posix.dirname(path));
    }
    for (const [path, entry] of retained) if (entry.type === "symlink" && !retained.has(entry.target!)) { retained.delete(path); omittedLinks.push({ path, target: entry.target!, reason: "omitted-target" }); changed = true; }
  }
  omittedLinks.sort((a, b) => order(a.path, b.path));

  /** The packaged tree: first-party entries as captured, dependency entries as retained by the platform filter. */
  const packaged = (path: string) => dependencyPath(path) ? retained.get(path) : capture.entries.get(path) ?? capture.implicitEntry(path);
  /** Resolves a root-relative path through the packaged tree, following retained links; undefined when any component is absent. */
  const lookup = (path: string): string | undefined => {
    let current = "";
    for (const part of path.split("/")) {
      const next = current ? `${current}/${part}` : part, entry = packaged(next);
      if (!entry) return;
      current = entry.type === "symlink" ? entry.target! : next;
      if (packaged(current)?.type !== "directory") return;
    }
    return current;
  };
  /** Node's node_modules lookup from an instance's real directory through every ancestor of the packaged tree, nearest first. */
  const resolveFrom = (directory: string, name: string): string | undefined => {
    for (let current = directory; ; current = posix.dirname(current)) {
      if (current !== "." && posix.basename(current) !== "node_modules") {
        const found = lookup(`${current}/node_modules/${name}`);
        if (found) return found;
      }
      if (current === ".") return lookup(`node_modules/${name}`);
    }
  };
  const instances: NativeInstance[] = [];
  for (const name of nativeRequired) {
    const found = [...manifests].filter(([path, manifest]) => manifest.name === name && retained.get(path)?.type === "directory").sort(([a], [b]) => order(a, b));
    if (!found.length) throw new Error(`nativeRequired package ${name} has no instance in the vendored tree for ${platform.os}/${platform.architecture}`);
    for (const [path, manifest] of found) {
      const resolved = Object.keys(object(manifest.optionalDependencies ?? {}, "optionalDependencies")).filter((dependency) => {
        const target = resolveFrom(path, dependency), companion = target ? fields.get(target) : undefined;
        return Boolean(companion && retained.get(target!)?.type === "directory" && constrained(companion));
      }).sort(order);
      if (!resolved.length) throw new Error(`nativeRequired package ${name} at ${path} resolves no platform-constrained optional dependency for ${platform.os}/${platform.architecture}; include the target's native companion package in the vendored tree`);
      instances.push({ name, ...(typeof manifest.version === "string" ? { version: manifest.version } : {}), path, resolved });
    }
  }

  const entries: TarEntry[] = [], identity: unknown[] = [], inventory: InventoryEntry[] = [];
  for (const [path, entry] of [...retained].sort(([a], [b]) => order(a, b))) {
    const destination = archivePath(`${prefix}/${path}`);
    if (entry.type === "directory") { entries.push({ type: "directory", path: destination }); identity.push({ path, type: "directory" }); }
    else if (entry.type === "file") { entries.push({ type: "file", path: destination, source: join(root, path), size: entry.size!, executable: entry.executable }); identity.push({ path, type: "file", digest: entry.digest, executable: Boolean(entry.executable) }); }
    else {
      const target = posix.relative(posix.dirname(path), entry.target!) || ".";
      entries.push({ type: "symlink", path: destination, target }); identity.push({ path, type: "symlink", target });
    }
    const manifest = manifests.get(path);
    if (manifest && entry.type === "directory" && typeof manifest.version === "string") inventory.push({ path, name: manifest.name as string, version: manifest.version, license: packageLicense(manifest.license), origin: "vendored" });
  }
  const report: VendoredPlatformReport = { omittedPackages, omittedLinks, omittedAddons, nativeRequired: { status: nativeRequired.length ? "resolved" : "unchecked", declared: nativeRequired, instances } };
  return { entries, identity: sha256(canonicalJSON({ policy: vendoredPolicy, entries: identity })), inventory, native, report };
}
