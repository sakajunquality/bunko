import { cleanupAfterTasks } from "../runtime/invocation.ts";
import { spawn } from "../runtime/invocation.ts";
import { supportedBunVersion, supportedBunRange } from "./bun-version.ts";
import { runtimeELF, releaseRevision, type downloadRuntime } from "./runtime-download.ts";
import { runtimeNotices } from "./runtime-notices.ts";
import { runtimeCpuLabel } from "./libc.ts";
import { locationHint, locationJoins, locationPackage, locationPackageDirectory, validateLocations, type LocationDiagnostics } from "./location-diagnostics.ts";
import { aotWarningReader, type AotDiagnostics } from "./aot-diagnostics.ts";
import { workerCode } from "./worker-code.ts";
import { packageLicense } from "./inventory.ts";
import { copyFile, chmod, lstat, mkdir, open, readFile, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, posix, relative, resolve, sep } from "node:path";
import { isBuiltin } from "node:module";
import { canonicalJSON, object } from "../oci/digest.ts";
import type { Project } from "./config.ts";
import { type InventoryEntry, inspectELF, packageRoot } from "./deps.ts";
import type { SyntaxCache } from "./syntax-cache.ts";
import { OUTPUT_DIRECTORY } from "./files.ts";

export interface Toolchain { path: string; version: string; revision: string }

function inside(root: string, path: string): boolean {
  const local = relative(root, path);
  return local !== ".." && !local.startsWith("../");
}

export interface BundleDiagnostic { name: string; message: string; file?: string; line?: number; column?: number }
function bundleDiagnostics(value: unknown): BundleDiagnostic[] {
  const position = (value: unknown) => typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
  return Array.isArray(value) ? value.map((entry) => {
    const item = object(entry, "Build diagnostic"), line = position(item.line), column = position(item.column);
    return { name: String(item.name ?? ""), message: String(item.message ?? ""), ...(typeof item.file === "string" ? { file: item.file, ...(line ? { line, ...(column ? { column } : {}) } : {}) } : {}) };
  }) : [];
}

const computedRequire = "will not be bundled because the argument is not a string literal";

/** A diagnostic's source file relative to the build context, or undefined when it has none or lies outside. */
async function diagnosticFile(entry: BundleDiagnostic, contextRoot: string): Promise<string | undefined> {
  if (!entry.file) return undefined;
  const real = await realpath(contextRoot).catch(() => contextRoot);
  const local = (isAbsolute(entry.file) ? relative(real, await realpath(entry.file).catch(() => entry.file!)) : entry.file).split(sep).join("/");
  return local === ".." || local.startsWith("../") || isAbsolute(local) ? undefined : local;
}

/** Every diagnostic with the place Bun reported it at, unless the message already names that file. */
export async function describeDiagnostics(diagnostics: BundleDiagnostic[], contextRoot: string): Promise<string> {
  const parts: string[] = [];
  for (const entry of diagnostics) {
    const file = await diagnosticFile(entry, contextRoot);
    parts.push(file && !entry.message.includes(file) ? `${entry.message} (${file}${entry.line ? `:${entry.line}${entry.column ? `:${entry.column}` : ""}` : ""})` : entry.message);
  }
  return parts.join("; ");
}

/**
 * bunko bundles with an empty `allowUnresolved` list unless the project sets one, so Bun rejects every `require()` whose
 * argument it cannot read. Say which settings accept or remove such a call; native packages get `nativeRequireHint` instead.
 */
export async function computedRequireHint(diagnostics: BundleDiagnostic[], contextRoot: string, native: ReadonlySet<string> = new Set()): Promise<string | undefined> {
  let found = false;
  for (const entry of diagnostics) {
    if (!entry.message.includes(computedRequire)) continue;
    const file = await diagnosticFile(entry, contextRoot), owner = file ? locationPackage(file) : undefined;
    if (!owner || !native.has(owner)) found = true;
  }
  return found ? `A computed require() is resolved at run time, so bunko rejects it by default. After checking that what it loads is in the image, allow such calls with "build": {"allowUnresolved": [""]}, or replace the module that makes the call through build.alias` : undefined;
}

/**
 * Bun refuses a computed `require()` before bunko's native addon check can run, and native packages
 * commonly load their platform binary that way. Name such a package and say what the mode allows.
 * A package counts as native when it ships a `.node` file or lists a platform-suffixed optional dependency.
 */
export async function nativeRequireHint(diagnostics: BundleDiagnostic[], contextRoot: string, mode: Project["mode"], declared: readonly string[] = [], names = new Set<string>()): Promise<string | undefined> {
  for (const entry of diagnostics) {
    if (!entry.file || !entry.message.includes(computedRequire)) continue;
    const real = await realpath(contextRoot).catch(() => contextRoot);
    const local = (isAbsolute(entry.file) ? relative(real, await realpath(entry.file).catch(() => entry.file!)) : entry.file).split(sep).join("/");
    const name = locationPackage(local);
    if (!name || local.startsWith("../")) continue;
    const directory = join(real, local.slice(0, local.lastIndexOf(`node_modules/${name}/`) + `node_modules/${name}`.length));
    const manifest = await Bun.file(join(directory, "package.json")).json().catch(() => undefined) as { optionalDependencies?: Record<string, unknown> } | undefined;
    const platformPackage = Object.keys(manifest?.optionalDependencies ?? {}).some((dependency) => /(?:^|[-/.])(?:linux|darwin|win32|android|freebsd)(?:[-.]|$)/.test(dependency));
    const shipped = platformPackage || (await readdir(directory, { recursive: true }).catch(() => [] as string[])).slice(0, 20000).some((path) => path.endsWith(".node"));
    if (shipped) names.add(name);
  }
  if (!names.size) return undefined;
  const quoted = [...names].sort().map((name) => JSON.stringify(name)).join(", "), one = names.size === 1;
  // bunko.external accepts declared production dependencies only; a transitive package is kept by externalizing what loads it.
  const transitive = [...names].some((name) => !declared.includes(name));
  const external = transitive ? `the declared ${one ? "dependency that loads it" : "dependencies that load them"}` : one ? "it" : "them";
  return mode === "compile"
    ? `${quoted} ${one ? "loads its" : "load their"} native addon through a computed require(), which compile mode cannot package. Replace ${one ? "it" : "them"} with a stub through build.alias, or use bundle mode with ${transitive ? external : "the package"} in bunko.external, or source mode`
    : `${quoted} ${one ? "loads its" : "load their"} native addon through a computed require(). Add ${external} to bunko.external so the package stays in node_modules, or replace ${one ? "it" : "them"} with a stub through build.alias`;
}

/**
 * Bun classifies an unresolvable module as a `ResolveMessage`, so a caller can
 * recover from it by widening the installed dependency tree. A `BuildMessage`
 * about a file that merely happens to be named like one is a different failure
 * and must not be retried, which is why the class, not the concatenated error
 * text, decides.
 */
export function unresolvedBundleImport(error: unknown): boolean {
  const diagnostics = (error as { diagnostics?: unknown })?.diagnostics;
  return bundleDiagnostics(diagnostics).some((entry) => entry.name === "ResolveMessage" && entry.message.startsWith("Could not resolve"));
}

export async function selectToolchain(path?: string): Promise<Toolchain> {
  const executable = path ? resolve(path) : Bun.which("bun");
  if (!executable) throw new Error(`Bun ${supportedBunRange} is required; install a supported version or set --bun-path`);
  const child = spawn([executable, "--revision"], { stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit !== 0) throw new Error(`Cannot run Bun: ${stderr.trim()}`);
  const match = /^(1\.\d+\.\d+)\+([a-f0-9]+)$/.exec(stdout.trim());
  if (!match || !supportedBunVersion(match[1])) throw new Error(`Supported toolchain: Bun ${supportedBunRange} (received ${stdout.trim()})`);
  return { path: executable, version: match[1]!, revision: match[2]! };
}

/** Bun's experimental executable options, validated against the selected toolchain and, for AOT, the host. */
export function experimentalCompileFlags(build: { trim?: true; aot?: true }, version: string, architecture: string, host: { platform: string; arch: string } = process): string[] {
  // Bun 1.5 introduced --trim and --aot; an older toolchain would reject the flags with an unrelated usage error.
  for (const key of ["trim", "aot"] as const) if (build[key] && !Bun.semver.satisfies(version, ">=1.5.0")) throw new Error(`build.${key} requires a Bun 1.5 or later toolchain`);
  // Bun's ahead-of-time compiler only emits machine code for the platform it runs on.
  if (build.aot && (host.platform !== "linux" || host.arch !== (architecture === "amd64" ? "x64" : "arm64"))) throw new Error(`build.aot cannot cross-compile: run bunko on linux/${architecture} or remove build.aot (host is ${host.platform}/${host.arch})`);
  return [...(build.trim ? ["--trim"] : []), ...(build.aot ? ["--aot"] : [])];
}

/**
 * The error for a failed `bun build --compile`. With `build.aot` the compiler's own first error is the cause,
 * so it is quoted; the libc requirement is mentioned only when the output is about libc, not for every failure.
 */
export function compileFailure(code: number, aot: boolean, output = ""): string {
  if (!aot) return `Bun compile failed (exit ${code})`;
  const lines = output.split("\n").map((line) => line.replace(/\x1b\[[0-9;]*m/g, "").trim());
  const first = lines.find((line) => /^error\b/i.test(line))?.replace(/[\x00-\x1f]/g, " ").slice(0, 512);
  const libc = lines.some((line) => /\b(?:g?libc|musl)\b/i.test(line));
  return `Bun compile failed (exit ${code})${first ? `: ${first}` : ""}; build.aot is experimental${libc ? " and requires the host libc to match runtime.libc" : first ? "" : ", see the compiler output above"}`;
}

/** Packages that bundled code locates through `require.resolve`, from the package-resolve diagnostics. */
export function resolvedPackages(locations: LocationDiagnostics): string[] {
  // Only the package name matters here; a diagnostic's subpath may be anything the scanner accepted.
  return [...new Set((locations.resolves?.warnings ?? []).map((warning) => warning.specifier.split("/").slice(0, warning.specifier.startsWith("@") ? 2 : 1).join("/")))].sort();
}

/**
 * A `build.packageFiles` value that covers every package named by an embedded path or a package-resolve diagnostic,
 * with the paths found next to their location references. The list is a starting point: an empty one only rewrites references.
 */
export async function packageFilesSuggestion(embedded: ReadonlyMap<string, string>, locations: LocationDiagnostics, inputs: Iterable<string>, contextRoot: string, current: Record<string, string[]>): Promise<string | undefined> {
  const found = new Map<string, Set<string>>();
  for (const name of embedded.keys()) found.set(name, new Set());
  for (const warning of locations.resolves?.warnings ?? []) {
    const parts = warning.specifier.split("/"), width = warning.specifier.startsWith("@") ? 2 : 1, name = parts.slice(0, width).join("/"), path = parts.slice(width).join("/");
    const paths = found.get(name) ?? found.set(name, new Set()).get(name)!;
    if (path && !path.split("/").some((part) => part === "" || part === "." || part === "..")) paths.add(path);
  }
  for (const name of Object.keys(current)) found.delete(name);
  if (!found.size) return undefined;
  const sources = [...inputs].sort();
  for (const [name, directory] of embedded) {
    const paths = found.get(name), root = join(contextRoot, directory);
    if (!paths) continue;
    for (const input of sources) {
      if (paths.size >= 8) break;
      if (!inside(root, input) || !/\.[cm]?[jt]sx?$/.test(input)) continue;
      const code = await readFile(input, "utf8").catch(() => "");
      let joins: string[] = [];
      try { joins = locationJoins(code, input); } catch { /* The worker already validated this input; a suggestion is optional. */ }
      for (const join_ of joins) {
        const path = relative(root, resolve(dirname(input), join_)).split(sep).join("/");
        if (!path || path === ".." || path.startsWith("../") || isAbsolute(path) || path.split("/").includes("node_modules")) continue;
        if (await lstat(join(root, path)).then((info) => info.isFile() || info.isDirectory(), () => false)) paths.add(path);
      }
    }
  }
  const value = Object.fromEntries([...found].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([name, paths]) => [name, [...paths].sort().slice(0, 8)]));
  return `To relocate ${found.size === 1 ? "this package" : "these packages"}, start from "build": {"packageFiles": ${JSON.stringify({ ...current, ...value })}}: the paths are those found next to the references, and an empty list only rewrites the references, so add any other file the package reads`;
}

/** Directory, under the image workdir, that holds the files `build.packageFiles` relocates. */
export const PACKAGE_FILES_DIRECTORY = ".bunko-packages";
const packageFileLimit = 100_000;

/** Copy each listed path from every installed version the worker recorded into `<name>@<version>` in the application output, as regular files and directories only. */
export async function shipPackageFiles(packageFiles: Record<string, string[]>, recorded: unknown, contextRoot: string, outdir: string): Promise<number> {
  const directories = object(recorded, "Relocated package directories");
  const destination = join(outdir, PACKAGE_FILES_DIRECTORY);
  if (await lstat(destination).then(() => true, () => false)) throw new Error(`Bun output already contains ${PACKAGE_FILES_DIRECTORY}, which build.packageFiles reserves`);
  let count = 0;
  let packageDirectory = "";
  const copy = async (from: string, to: string, name: string, path: string): Promise<void> => {
    const info = await lstat(from);
    if (info.isSymbolicLink()) throw new Error(`build.packageFiles path ${JSON.stringify(path)} in ${JSON.stringify(name)} contains a symbolic link`);
    if (info.isDirectory()) {
      await mkdir(to, { recursive: true });
      for (const entry of (await readdir(from)).sort()) await copy(join(from, entry), join(to, entry), name, path);
    } else if (info.isFile()) {
      if (++count > packageFileLimit) throw new Error(`build.packageFiles selects more than ${packageFileLimit} files`);
      // Native code would bypass the architecture, ELF and libc checks that dependency layers apply.
      const head = Buffer.alloc(4), handle = await open(from, "r");
      try { await handle.read(head, 0, 4, 0); } finally { await handle.close(); }
      if (from.endsWith(".node") || head.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) throw new Error(`build.packageFiles path ${JSON.stringify(path)} in ${JSON.stringify(name)} contains a native binary (${relative(packageDirectory, from)}); native code must stay in node_modules through bundle mode and bunko.external`);
      await mkdir(dirname(to), { recursive: true });
      await copyFile(from, to);
      await chmod(to, info.mode & 0o111 ? 0o755 : 0o644);
    } else throw new Error(`build.packageFiles path ${JSON.stringify(path)} in ${JSON.stringify(name)} contains an entry that is not a regular file or directory`);
  };
  for (const [name, paths] of Object.entries(packageFiles).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
    const installed = Object.entries(directories[name] === undefined ? {} : object(directories[name], "Relocated package versions")).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
    if (!installed.length) throw new Error(`build.packageFiles lists ${JSON.stringify(name)}, which the bundle does not load`);
    for (const [version, directory] of installed) {
      if (!/^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/.test(version) || typeof directory !== "string" || isAbsolute(directory) || directory.split("/").includes("..") || !directory.split("/").includes("node_modules")) throw new Error("Invalid relocated package directory");
      packageDirectory = join(contextRoot, directory);
      // Each loaded version reads its own copy, so a listed path must exist in every one of them.
      const label = installed.length > 1 ? `${name}@${version}` : name;
      for (const path of paths) {
        const from = join(contextRoot, directory, path);
        if (!await lstat(from).then(() => true, () => false)) throw new Error(`build.packageFiles path ${JSON.stringify(path)} does not exist in ${JSON.stringify(label)}`);
        // lstat follows links in parent components, so each one is checked before the path is read.
        const parts = path.split("/");
        for (let depth = 1; depth < parts.length; depth++) if ((await lstat(join(contextRoot, directory, ...parts.slice(0, depth)))).isSymbolicLink()) throw new Error(`build.packageFiles path ${JSON.stringify(path)} in ${JSON.stringify(label)} contains a symbolic link`);
        await copy(from, join(destination, `${name}@${version}`, path), label, path);
      }
    }
  }
  return count;
}

export async function bundle(project: Project, toolchain: Toolchain, root: string, log: (message: string) => void, contextRoot = root, syntax?: SyntaxCache, compileRuntime?: Awaited<ReturnType<typeof downloadRuntime>>): Promise<{ locations: LocationDiagnostics; aotWarnings?: AotDiagnostics; outdir: string; entry: string; entrypoints?: Record<string, string>; inventory: InventoryEntry[]; inputs: string[] }> {
  const outdir = join(root, OUTPUT_DIRECTORY, "out");
  await mkdir(outdir, { recursive: true });
  const home = join(root, OUTPUT_DIRECTORY, "home");
  await mkdir(join(home, "config"), { recursive: true, mode: 0o700 });
  for (const file of ["errors.json", "meta.json", "validation.json", "locations.json", "package-files.json"]) await rm(join(root, OUTPUT_DIRECTORY, file), { force: true });
  const worker = join(root, OUTPUT_DIRECTORY, "worker.js");
  const settings = join(root, OUTPUT_DIRECTORY, "worker.json");
  await writeFile(worker, await workerCode(), { mode: 0o600 });
  const manifest = object(JSON.parse(project.manifestText), "package.json");
  const dependencies = [...new Set(["dependencies", "optionalDependencies", "peerDependencies"].flatMap((field) => Object.keys(object(manifest[field] ?? {}, field))))].sort();
  await writeFile(settings, JSON.stringify({ target: project.runtimeKind, root, contextRoot, outdir, entrypoint: project.entrypoint, entrypoints: project.entrypoints, external: project.external, minify: project.build.minify, sourcemap: project.build.sourcemap, define: project.build.define, allowUnresolved: project.build.allowUnresolved, alias: project.build.alias, ...(project.build.packageFiles ? { packageFiles: Object.keys(project.build.packageFiles), packageFilesRoot: posix.join(project.workdir, PACKAGE_FILES_DIRECTORY) } : {}), dependencies, dependenciesShipped: project.depsStrategy === "production" && project.external.length > 0 }), { mode: 0o600 });
  await writeFile(join(root, OUTPUT_DIRECTORY, "bunfig.toml"), "");
  const args = [toolchain.path, "--no-env-file", `--config=${OUTPUT_DIRECTORY}/bunfig.toml`, worker, settings];
  await rm(join(root, OUTPUT_DIRECTORY, "errors.json"), { force: true });
  const child = spawn(args, {
    cwd: root,
    env: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), PATH: process.env.PATH ?? "", NODE_ENV: "production", TZ: "UTC", LANG: "C", LC_ALL: "C" },
    stdout: "pipe", stderr: "pipe",
  });
  const drain = async (stream: ReadableStream<Uint8Array>) => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) log(decoder.decode(chunk, { stream: true }));
    const last = decoder.decode();
    if (last) log(last);
  };
  const [, , exit] = await Promise.all([drain(child.stdout), drain(child.stderr), child.exited]);
  if (exit !== 0) {
    const errors = Bun.file(join(root, OUTPUT_DIRECTORY, "errors.json"));
    const diagnostics = await errors.exists() ? bundleDiagnostics(await errors.json()) : [];
    const detail = (await describeDiagnostics(diagnostics, contextRoot)).slice(0, 8192);
    const native = new Set<string>();
    const hints = [await nativeRequireHint(diagnostics, contextRoot, project.mode, dependencies, native), await computedRequireHint(diagnostics, contextRoot, native)].filter((hint) => hint !== undefined);
    throw Object.assign(new Error(`Bun build failed (exit ${exit})${detail ? `: ${detail}` : ""}${hints.map((hint) => `. ${hint}`).join("")}`), { diagnostics });
  }
  if (syntax) {
    const stats = object(JSON.parse(await readFile(join(root, OUTPUT_DIRECTORY, "validation.json"), "utf8")), "Worker validation statistics");
    if (![stats.parsed, stats.bytes].every((value) => typeof value === "number" && Number.isSafeInteger(value) && value >= 0)) throw new Error("Invalid worker validation statistics");
    syntax.stats.parsed += stats.parsed as number; syntax.stats.bytes += stats.bytes as number;
  }
  const locations = validateLocations(JSON.parse(await readFile(join(root, OUTPUT_DIRECTORY, "locations.json"), "utf8")));
  const meta = object(JSON.parse(await readFile(join(root, OUTPUT_DIRECTORY, "meta.json"), "utf8")), "Bun metafile");
  const outputs = object(meta.outputs, "Bun metafile outputs");
  const inputs = new Set(Object.keys(object(meta.inputs, "Bun metafile inputs")).map((path) => resolve(root, path)));
  for (const path of inputs) {
    if (!inside(contextRoot, path)) throw new Error(`Build input escaped the project snapshot: ${path}`);
  }
  const candidates = Object.entries(outputs).filter(([path, value]) => {
    const output = object(value, "Bun output");
    return output.entryPoint === project.entrypoint && /\.[cm]?js$/.test(path);
  });
  if (candidates.length !== 1) throw new Error("Cannot identify the server entrypoint in Bun's metafile");
  let entrypoints: Record<string, string> | undefined;
  if (project.entrypoints) {
    entrypoints = {};
    for (const [name, source] of Object.entries(project.entrypoints).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) {
      const matches = Object.entries(outputs).filter(([path, output]) => object(output, "Bun output").entryPoint === source && /\.[cm]?js$/.test(path));
      if (matches.length !== 1) throw new Error(`Cannot identify emitted entrypoint: ${name}`);
      entrypoints[name] = relative(outdir, resolve(outdir, matches[0]![0]));
    }
  }
  for (const [path, value] of Object.entries(outputs)) {
    const full = resolve(outdir, path);
    if (relative(outdir, full).startsWith("..")) throw new Error("Bun output escaped the output directory");
    // Compile mode rejects runtime externals, so the bundle-mode advice would be a dead end there.
    if (path.endsWith(".node")) throw new Error(project.mode === "compile" ? `Compile mode cannot package the native addon ${path}; use bundle mode with the package in bunko.external, remove the import from the compiled entrypoint, or replace the package with a stub through build.alias` : "Native modules must be declared in bunko.external");
    const output = object(value, "Bun output");
    if (Array.isArray(output.imports)) {
      for (const value of output.imports) {
        const item = object(value, "Bun output import");
        if (project.runtimeKind === "node" && typeof item.path === "string" && /^bun(?::|$)/.test(item.path)) throw new Error("Bun-only external import in Node bundle");
        if (item.external && (typeof item.path !== "string" || (!isBuiltin(item.path) && !(project.runtimeKind !== "node" && /^bun(?::|$)/.test(item.path)) && !project.external.includes(packageRoot(item.path))))) throw new Error(`Unpackaged external import: ${String(item.path)}`);
      }
    }
  }
  // Bun's metafile still omits sourcemap files in 1.3.13. Enumerate the emitted tree.
  for await (const path of new Bun.Glob("**/*.{js,mjs,cjs,css}.map").scan({ cwd: outdir })) {
    const full = join(outdir, path);
    const map = object(JSON.parse(await readFile(full, "utf8")), "Sourcemap");
    if (!Array.isArray(map.sources) || !map.sources.every((s) => typeof s === "string")) throw new Error("Unsupported sourcemap structure");
    map.sources = map.sources.map((source) => {
      const sourceRoot = typeof map.sourceRoot === "string" ? map.sourceRoot : "";
      // Bun 1.3.11 can make sources relative to outdir even for nested .map files.
      const candidates = [...new Set([resolve(dirname(full), sourceRoot, source), resolve(outdir, sourceRoot, source)])].filter((path) => inputs.has(path));
      if (candidates.length !== 1) throw new Error(`Cannot resolve sourcemap source: ${source}`);
      const local = relative(contextRoot, candidates[0]!);
      if (local.startsWith("..")) throw new Error("Sourcemap source escaped the project");
      return `bunko:///${local}`;
    });
    delete map.sourceRoot;
    await writeFile(full, canonicalJSON(map));
  }
  if (project.build.packageFiles) {
    const count = await shipPackageFiles(project.build.packageFiles, JSON.parse(await readFile(join(root, OUTPUT_DIRECTORY, "package-files.json"), "utf8")), contextRoot, outdir);
    log(`Relocated ${Object.keys(project.build.packageFiles).sort().map((name) => JSON.stringify(name)).join(", ")} to ${posix.join(project.workdir, PACKAGE_FILES_DIRECTORY)} (${count} file${count === 1 ? "" : "s"})\n`);
  }
  // Module-location inlining can bake the random build snapshot into runnable code.
  // A stable host path would still be invalid inside the image; require relocation instead.
  const prefixes = [contextRoot, JSON.stringify(contextRoot).slice(1, -1)];
  const embedded = new Map<string, string>(), embeddedOutputs: string[] = [];
  let embeddedApplication: string | undefined;
  for (const path of Object.keys(outputs).filter((path) => /\.[cm]?js$/.test(path))) {
    const code = await readFile(resolve(outdir, path), "utf8");
    // Bun escapes non-ASCII paths (including TMPDIR) in emitted string literals.
    const decoded = code.replace(/\\u\{([0-9a-fA-F]{1,6})\}|\\u([0-9a-fA-F]{4})|\\x([0-9a-fA-F]{2})/g, (escape, point, unit, byte) => {
      const value = Number.parseInt(point ?? unit ?? byte, 16);
      return value <= 0x10ffff ? String.fromCodePoint(value) : escape;
    });
    if (!prefixes.some((prefix) => code.includes(prefix) || decoded.includes(prefix))) continue;
    embeddedOutputs.push(relative(outdir, resolve(outdir, path)));
    // Every embedded path names what put it there: the installed directory of a package, or an application file.
    for (const text of [code, decoded]) for (const prefix of prefixes) for (let at = text.indexOf(prefix); at >= 0; at = text.indexOf(prefix, at + prefix.length)) {
      const local = /^[^"'`\\\s]*/.exec(text.slice(at + prefix.length, at + prefix.length + 4096))![0].replace(/^\/+/, "");
      const owner = locationPackageDirectory(`${local}/_`);
      if (owner) { const previous = embedded.get(owner.name); if (previous === undefined || owner.directory < previous) embedded.set(owner.name, owner.directory); }
      else embeddedApplication ??= local || ".";
    }
  }
  if (embeddedOutputs.length) {
    // Only packages whose path was embedded need a change, whichever other packages mention their location.
    const known = new Map((locations.packages ?? []).map((item) => [item.name, item]));
    const packages = embedded.size ? [...embedded.keys()].sort().map((name) => known.get(name) ?? { name, declared: dependencies.includes(name), via: [] }) : locations.packages;
    const hint = locationHint(packages, project.mode === "compile", resolvedPackages(locations));
    const suggestion = project.runtimeKind === "node" ? undefined : await packageFilesSuggestion(embedded, locations, inputs, contextRoot, project.build.packageFiles ?? {});
    throw new Error(`Bundle contains a build snapshot path in ${embeddedOutputs.join(", ")}. ${hint ?? "Use source mode or an explicit runtime asset root"}${embeddedApplication !== undefined && !embedded.size ? ` (embedded: ${embeddedApplication})` : ""}.${suggestion ? ` ${suggestion}.` : ""} Module-location warnings cannot waive embedded build paths.`);
  }
  const inventory: InventoryEntry[] = [];
  const packageDirectories = new Set<string>();
  for (const input of inputs) {
    if (!relative(contextRoot, input).split("/").includes("node_modules")) continue;
    let directory = dirname(input);
    while (inside(contextRoot, directory) && directory !== contextRoot) {
      if (packageDirectories.has(directory)) break;
      const manifest = Bun.file(join(directory, "package.json"));
      if (await manifest.exists()) {
        const pkg = object(await manifest.json(), "Bundled package");
        if (typeof pkg.name === "string" && typeof pkg.version === "string") {
          packageDirectories.add(directory);
          inventory.push({ path: relative(contextRoot, directory), name: pkg.name, version: pkg.version, license: packageLicense(pkg.license) });
          break;
        }
      }
      directory = dirname(directory);
    }
  }
  // A relocated package located only through require.resolve has no bundled input, but its files ship in the image.
  if (project.build.packageFiles) for (const directory of Object.values(object(JSON.parse(await readFile(join(root, OUTPUT_DIRECTORY, "package-files.json"), "utf8")), "Relocated package directories")).flatMap((installed) => Object.values(object(installed, "Relocated package versions")))) {
    const full = resolve(contextRoot, String(directory));
    if (packageDirectories.has(full)) continue;
    const pkg = object(await Bun.file(join(full, "package.json")).json(), "Relocated package");
    if (typeof pkg.name === "string" && typeof pkg.version === "string") { packageDirectories.add(full); inventory.push({ path: relative(contextRoot, full), name: pkg.name, version: pkg.version, license: packageLicense(pkg.license) }); }
  }
  inventory.sort((a, b) => a.path.localeCompare(b.path));
  if (project.mode === "compile") {
    if (project.build.sourcemap !== "none") throw new Error("Compile mode does not support external sourcemaps");
    // Recompiling emitted JavaScript cannot embed Bun's serialized HTML manifest.
    // Additional outputs must not be silently discarded from the runtime image.
    if (Object.keys(outputs).length !== 1) throw new Error("Compile mode requires a single JavaScript output; use bundle mode for HTML, CSS or other emitted assets");
    if (!compileRuntime || compileRuntime.metadata.libc !== project.runtimeLibc || compileRuntime.metadata.version !== toolchain.version || compileRuntime.metadata.expectedRevision !== toolchain.revision || compileRuntime.metadata.cpu !== runtimeCpuLabel(project.platform, project.runtimeCpu)) throw new Error("Compile mode requires a verified matching Bun release runtime");
    const runtimePath = join(root, OUTPUT_DIRECTORY, "compile-runtime");
    await copyFile(compileRuntime.executable.source, runtimePath);
    const experimental = experimentalCompileFlags(project.build, toolchain.version, project.platform.architecture);
    const executable = "bunko-app";
    // The ahead-of-time compiler type-checks with the nearest tsconfig.json, which is the project's: its "types" name
    // development packages that the production build tree does not install. The bundled JavaScript needs none of it.
    const detached = join(root, OUTPUT_DIRECTORY, "compile-tsconfig.json");
    if (project.build.aot) await writeFile(detached, "{}\n");
    const target = project.platform.architecture === "amd64" ? `bun-linux-x64${project.runtimeLibc === "musl" ? "-musl" : ""}-${project.runtimeCpu}` : project.runtimeLibc === "musl" ? "bun-linux-arm64-musl" : "bun-linux-arm64";
    let compiledSuccessfully = false, aotWarnings: AotDiagnostics | undefined;
    try {
      const compiled = spawn([toolchain.path, "build", `./${candidates[0]![0]}`, "--compile", ...(project.runtimeArgs.length ? [`--compile-exec-argv=${project.runtimeArgs.join(" ")}`] : []), `--target=${target}`, `--compile-executable-path=${runtimePath}`, ...(project.build.minify ? ["--minify"] : []), ...experimental, ...(project.build.aot ? [`--tsconfig-override=${detached}`] : []), `--outfile=${executable}`, `--config=${join(root, OUTPUT_DIRECTORY, "bunfig.toml")}`, "--env=disable", "--no-env-file"],
        { cwd: outdir, env: { HOME: home, XDG_CONFIG_HOME: join(home, "config"), PATH: process.env.PATH ?? "", TZ: "UTC", LANG: "C", LC_ALL: "C" }, stdout: "pipe", stderr: "pipe" });
      // The AOT compiler prints a source excerpt per warning, which for a minified bundle can be the whole program on one line.
      // Its output is therefore read incrementally into one bounded record per warning; a failed compile shows its bounded tail.
      const reader = project.build.aot ? aotWarningReader([outdir, await realpath(outdir)]) : undefined;
      const read = async (stream: ReadableStream<Uint8Array>) => {
        const decoder = new TextDecoder();
        for await (const chunk of stream) reader!.push(decoder.decode(chunk, { stream: true }));
        reader!.push(decoder.decode());
      };
      const [, , code] = await Promise.all([drain(compiled.stdout), reader ? read(compiled.stderr) : drain(compiled.stderr), compiled.exited]);
      if (reader && code) log(reader.tail());
      if (reader && !code) aotWarnings = reader.finish();
      if (code) throw new Error(compileFailure(code, project.build.aot === true, reader?.tail()));
      compiledSuccessfully = true;
    } finally {
      if (compiledSuccessfully) await rm(runtimePath, { force: true });
      else await cleanupAfterTasks(() => rm(runtimePath, { force: true }));
    }
    // Bun 1.3.12+ rewrites ELF sections, so the runtime is not a byte-identical prefix.
    const compiledBytes = await readFile(join(outdir, executable));
    if (releaseRevision(compiledBytes, toolchain) !== compileRuntime.metadata.releaseRevision) throw new Error("Compiled application runtime revision differs from the authenticated release");
    runtimeELF(compiledBytes, project.platform, project.runtimeLibc);
    if (!await inspectELF(join(outdir, executable), project.platform)) throw new Error("Compiled application is not a target Linux ELF executable");
    await chmod(join(outdir, executable), 0o755);
    for (const path of Object.keys(outputs)) await rm(resolve(outdir, path), { force: true });
    const notices = join(outdir, ".bunko-runtime");
    await mkdir(notices, { recursive: true });
    await writeFile(join(notices, "LICENSE.md"), runtimeNotices[toolchain.version]!);
    await writeFile(join(notices, "SOURCE.json"), canonicalJSON({ version: compileRuntime.metadata.version, revision: compileRuntime.metadata.releaseRevision, source: `https://github.com/oven-sh/bun/tree/${compileRuntime.metadata.releaseRevision}`, archive: compileRuntime.metadata.url, archiveDigest: compileRuntime.metadata.archiveDigest }));
    return { locations, aotWarnings, outdir, inventory, inputs: [...inputs].map((path) => relative(contextRoot, path)), entry: executable };
  }
  return { locations, outdir, entrypoints, inventory, inputs: [...inputs].map((path) => relative(contextRoot, path)), entry: relative(outdir, resolve(outdir, candidates[0]![0])) };
}
