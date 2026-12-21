import { validateUser } from "../oci/image.ts";

import { readConfigInput, parseConfigInput } from "./config-input.ts";
import { runtimeKind, nodeMajor, nodePath, nodeArguments } from "./node-runtime.ts";
import { runtimeCpu, runtimeLibc, type Libc, type RuntimeCpu } from "./libc.ts";
import { assetMode } from "./asset-policy.ts";
import { localPlatform, platform } from "./platforms.ts";
export { platform };
import type { FileMode } from "../oci/tar.ts";
import { validateRuntimeArgs, compileRuntimeArgs } from "./runtime-args.ts";
import { inheritedWorkspaceDefaults, workspaceDefaults } from "./workspace-defaults.ts";
import { toolchainRequirements, type ToolchainRequirements } from "./toolchain-policy.ts";
import { assetMappings, type AssetMapping } from "./asset-contexts.ts";
import { readBunfig } from "./bunfig.ts";
import { catalogs, catalogSpecifier, registrySpecifier } from "./catalogs.ts";
import packageMetadata from "../../package.json";
import { readFile, realpath, stat, lstat } from "node:fs/promises";
import { basename, isAbsolute, join, posix, relative, resolve } from "node:path";
import { object } from "../oci/digest.ts";
import { isBuiltin } from "node:module";
import { packageRoot } from "./deps.ts";
import type { RegistryOptions } from "../oci/registry.ts";
import type { Platform } from "../oci/types.ts";
import type { Workspace } from "./workspace.ts";

export const VERSION = packageMetadata.version;

export interface BuildOptions {
  offline?: boolean;
  runtimeArgs?: string[];
  path: string;
  assetContexts?: Record<string, string>;
  define?: Record<string, string>;
  progress?: (event: import("./progress.ts").ProgressEvent) => void;
  imageLabels?: Record<string, string>;
  imageAnnotations?: Record<string, string>;
  imageUser?: string;
  imageRefs?: string;
  mode?: string;
  moduleLocations?: string;
  jobs?: number;
  appCache?: boolean;
  targets?: string[];
  sbom?: boolean;
  sbomEvidence?: boolean;
  baseSBOMs?: Record<string, string>;
  depsVerifyKey?: string;
  supplyChainPolicy?: "ci";
  provenance?: boolean;
  sign?: "key" | "keyless";
  signIdentityToken?: string;
  sigstoreConfig?: string;
  signTlog?: boolean;
  signKey?: string;
  cosignPath?: string;
  depsStrategy?: string;
  depsSource?: string;
  externalDeps?: Record<string, string>;
  externalDepsByTarget?: Record<string, Record<string, string>>;
  sharedDeps?: boolean;
  output?: string;
  push?: boolean;
  repo?: string;
  bare?: boolean;
  tags?: string[];
  tagConflict?: "fail" | "skip";
  tarball?: string;
  local?: boolean;
  kind?: string;
  dryRun?: boolean;
  deep?: boolean;
  cacheDir?: string;
  localCache?: boolean;
  cacheRepo?: string;
  cacheFrom?: string[];
  cacheTo?: string[];
  cacheWrite?: boolean;
  cacheExportError?: "warn" | "fail";
  registryCache?: boolean;
  registry?: RegistryOptions;
  installCache?: string;
  runtimeCache?: string;
  assetCache?: string;
  runtimeInject?: string;
  runtimeLibc?: string;
  runtimeCpu?: string;
  runtimeKind?: string;
  base?: string;
  baseLayout?: string;
  platform?: string;
  bunPath?: string;
  report?: string;
  reproducible?: boolean;
  verifyDeterministic?: boolean;
  noIndex?: boolean;
  gitMetadata?: boolean;
  /** Read Git labels from this checkout instead of the input directory, for inputs staged outside the repository. */
  gitMetadataFrom?: string;
  log?: (message: string) => void;
}

/**
 * One acknowledged undeclared/optional import: the importing package, the name it fails to declare, and optionally the exact importer version the
 * acknowledgement is pinned to. `reason` is documentation only. Acknowledgements are a reporting-time filter and never enter a cache or plan key.
 */
export interface AcknowledgedImport { package: string; name: string; version?: string; reason?: string }

export interface Project {
  inheritedDefaults: string[];
  runtimeCAs: string[];
  runtimeSystemCaTrust: boolean;
  assetExcludes: string[];
  assetMode?: FileMode;
  runtimeArgs: string[];
  toolchainRequirements: ToolchainRequirements;
  mode: "bundle" | "compile" | "source";
  moduleLocations: "warn" | "error";
  /** Policies for diagnostics, evaluated on cache hits as well; they are not bundler settings and stay outside `build`. */
  packageResolves: "warn" | "error";
  aotWarnings: "warn" | "error" | string[];
  directory: string;
  manifestText: string;
  workspace?: Workspace;
  targetPath: string;
  name: string;
  entrypoint: string;
  entrypoints?: Record<string, string>;
  defaultEntrypoint?: string;
  platform: Platform;
  platforms: Platform[];
  external: string[];
  depsStrategy: "production" | "closure";
  /** Absent for the default install policy; `vendored` packages a host-supplied node_modules tree. */
  depsSource?: "vendored";
  /** Package names whose packaged instances must resolve a platform-constrained optional dependency (vendored only). */
  nativeRequired?: string[];
  base?: string;
  workdir: string;
  bunPath: string;
  runtimeInject?: "release";
  runtimeLibc: Libc;
  /** x64 release build for compile mode and runtime injection; arm64 targets ignore it. */
  runtimeCpu: RuntimeCpu;
  runtimeKind?: "node";
  nodeVersion?: string;
  user?: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  inheritBaseOciLabels?: boolean;
  allowIgnoredScripts?: string[];
  undeclaredImports: "warn" | "error" | "off" | "strict";
  acknowledgedImports: AcknowledgedImport[];
  annotations: Record<string, string>;
  dataPath?: string;
  ports?: number[];
  args: string[];
  assets: string[];
  assetMappings: AssetMapping[];
  /** `trim` and `aot` are present only when enabled, so the application cache key of every other build is unchanged. */
  /** `alias` maps exact module specifiers to project files that the bundler loads in their place. */
  /** `packageFiles` lists, per bundled package, the files shipped under `<workdir>/.bunko-packages/<name>` that its relocated module-relative paths point at. */
  build: { alias?: Record<string, string>; packageFiles?: Record<string, string[]>; allowUnresolved?: string[]; minify: boolean; sourcemap: "none" | "external"; define: Record<string, string>; trim?: true; aot?: true };
}

function knownKeys(value: Record<string, unknown>, allowed: string[], name: string) {
  for (const key of Object.keys(value)) if (!allowed.includes(key)) throw new Error(`Unsupported ${name} setting: ${key}`);
}

function strings(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string" && !item.includes("\0"))) throw new Error(`${name} must be an array of strings without NUL characters`);
  return value;
}

function stringMap(value: unknown, name: string): Record<string, string> {
  if (value === undefined) return {};
  const result = object(value, name);
  if (!Object.values(result).every((item) => typeof item === "string" && !item.includes("\0"))) throw new Error(`${name} values must be strings without NUL characters`);
  return result as Record<string, string>;
}

/** The exactness rule deps.allowIgnoredScripts uses: one package name, never a subpath, a range or an empty string. */
function exactPackageName(value: unknown): value is string {
  if (typeof value !== "string" || !value) return false;
  try { return packageRoot(value) === value; } catch { return false; }
}

/** Code-unit ordering, like every other sorted configuration list here: locale collation would make the parsed order depend on the host's ICU data. */
export function byAcknowledgement(a: AcknowledgedImport, b: AcknowledgedImport): number {
  const keys = (entry: AcknowledgedImport) => [entry.package, entry.name, entry.version ?? ""];
  const [left, right] = [keys(a), keys(b)];
  for (let index = 0; index < left.length; index++) if (left[index] !== right[index]) return left[index]! < right[index]! ? -1 : 1;
  return 0;
}

/** An acknowledgement pins one resolved importer version, never a range: findings carry the exact version an instance's manifest declares. */
function exactVersion(value: unknown): value is string {
  if (typeof value !== "string" || value.trim() !== value) return false;
  const match = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/.exec(value);
  return Boolean(match && !match[4]?.split(".").some((identifier) => /^0\d+$/.test(identifier)));
}

/**
 * `deps.acknowledgedImports`: known findings the scan should stop reporting. Entries are validated strictly — an unknown key, a loose package name
 * or a duplicate is a typo that would silently keep warning — and sorted so the parsed configuration is deterministic.
 */
function acknowledgedImports(value: unknown): AcknowledgedImport[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("deps.acknowledgedImports must be an array of {package, name} entries");
  const entries = value.map((raw, index) => {
    const name = `deps.acknowledgedImports[${index}]`;
    const entry = object(raw, name);
    knownKeys(entry, ["package", "name", "version", "reason"], name);
    if (!exactPackageName(entry.package)) throw new Error(`${name}.package must be an exact package name`);
    if (!exactPackageName(entry.name)) throw new Error(`${name}.name must be an exact package name`);
    if (entry.version !== undefined && !exactVersion(entry.version)) throw new Error(`${name}.version must be an exact version string`);
    if (entry.reason !== undefined && (typeof entry.reason !== "string" || entry.reason.includes("\0"))) throw new Error(`${name}.reason must be a string`);
    return { package: entry.package, name: entry.name, ...(entry.version === undefined ? {} : { version: entry.version as string }), ...(entry.reason === undefined ? {} : { reason: entry.reason as string }) } satisfies AcknowledgedImport;
  });
  const seen = new Set<string>();
  for (const entry of entries) {
    const key = JSON.stringify([entry.package, entry.name, entry.version ?? null]);
    if (seen.has(key)) throw new Error(`deps.acknowledgedImports has a duplicate entry for ${entry.package}${entry.version ? `@${entry.version}` : ""} -> ${entry.name}`);
    seen.add(key);
  }
  return entries.sort(byAcknowledgement);
}

function optionalString(value: unknown, name: string): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string" || !value || value.includes("\0")) throw new Error(`${name} must be a non-empty string`);
  return value;
}

export function relativePath(value: string, name: string): string {
  if (isAbsolute(value) || value.includes("\\") || value.includes("\0") || value.split("/").includes("..")) throw new Error(`${name} must stay inside the project: ${value}`);
  const normalized = posix.normalize(value);
  if (normalized === "." || normalized.startsWith("../")) throw new Error(`Invalid ${name}: ${value}`);
  return normalized;
}

export function absolutePath(value: string, name: string): string {
  if (!posix.isAbsolute(value) || value === "/" || posix.normalize(value) !== value || value.includes("\\") || /[\x00-\x1f]/.test(value)) throw new Error(`${name} must be a normalized absolute path other than /`);
  return value;
}


export function epoch(value = process.env.SOURCE_DATE_EPOCH): number {
  if (value === undefined) return 0;
  if (!/^(0|[1-9][0-9]*)$/.test(value)) throw new Error("SOURCE_DATE_EPOCH must be a non-negative integer");
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number > 253402300799) throw new Error("SOURCE_DATE_EPOCH is outside the supported RFC3339 range");
  return number;
}

export function validateDependencySpecs(manifest: Record<string, unknown>, workspace?: Workspace): void {
  const definitions = workspace ? catalogs(workspace.packages[0]!.manifest) : undefined;
  if (!workspace && (manifest.catalog !== undefined || manifest.catalogs !== undefined)) throw new Error("Catalogs require a workspace");
  for (const field of ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"]) {
    for (const [name, specifier] of Object.entries(object(manifest[field] ?? {}, field))) {
      packageRoot(name);
      if (typeof specifier === "string" && specifier.startsWith("workspace:")) {
        if (!workspace?.packages.some((p) => p.path && p.manifest.name === name) || /[\/\\\0]/.test(specifier.slice(10)) || !specifier.slice(10)) throw new Error(`Invalid workspace dependency: ${name}`);
        continue;
      }
      if (typeof specifier === "string" && specifier.startsWith("catalog:")) {
        if (!workspace) throw new Error("Catalogs require a workspace");
        catalogSpecifier(definitions!, name, specifier);
      } else registrySpecifier(name, specifier);
    }
  }
}

export async function loadProject(options: BuildOptions, workspace?: Workspace): Promise<Project> {
  if (options.tagConflict !== undefined && !["fail", "skip"].includes(options.tagConflict)) throw new Error("Tag conflict policy must be fail or skip");
  const directory = await realpath(resolve(options.path.replace(/^bunko:\/\//, "")));
  const manifestText = await readConfigInput(directory, "package.json");
  const manifest = object(parseConfigInput(manifestText, "package.json", JSON.parse), "package.json");
  if (manifest.workspaces !== undefined && !workspace) throw new Error("Workspace root requires target discovery");
  // A standalone vendored target resolves no dependency specifier and consumes no install settings, so neither is validated.
  const requestedSource = options.depsSource ?? (manifest.bunko && typeof manifest.bunko === "object" && !Array.isArray(manifest.bunko) ? (manifest.bunko as Record<string, unknown>).depsSource : undefined);
  if (requestedSource !== undefined && requestedSource !== "install" && requestedSource !== "vendored") throw new Error("depsSource must be install or vendored");
  if (requestedSource !== "vendored" || workspace) {
    validateDependencySpecs(manifest, workspace);
    await readBunfig(directory);
  }
  const memberConfig = manifest.bunko === undefined ? {} : object(manifest.bunko, "bunko");
  const config = workspaceDefaults(memberConfig, workspace?.packages[0]?.manifest.bunko, Boolean(workspace && directory === workspace.directory));
  const inherited = inheritedWorkspaceDefaults(memberConfig, workspace?.packages[0]?.manifest.bunko);
  const replaced = [
    ...(options.mode !== undefined ? ["mode"] : []), ...(options.base !== undefined || options.baseLayout !== undefined || process.env.BUNKO_DEFAULT_BASE !== undefined ? ["base"] : []),
    ...(options.platform !== undefined || process.env.BUNKO_DEFAULT_PLATFORMS !== undefined ? ["platforms"] : []), ...(options.imageUser !== undefined ? ["user"] : []),
    ...(options.runtimeKind !== undefined ? ["runtime.kind"] : []), ...(options.runtimeLibc !== undefined ? ["runtime.libc"] : []), ...(options.runtimeCpu !== undefined ? ["runtime.cpu"] : []), ...(options.runtimeArgs !== undefined ? ["runtime.args"] : []), ...(options.runtimeInject !== undefined ? ["runtime.inject"] : []),
    ...(options.depsStrategy !== undefined ? ["deps.strategy"] : []), ...(options.depsSource !== undefined ? ["depsSource"] : []), ...(options.moduleLocations !== undefined ? ["build.moduleLocations"] : []),
    ...Object.keys(options.define ?? {}).map((name) => `build.define.${name}`),
    ...Object.keys(options.imageLabels ?? {}).map((name) => `labels.${name}`), ...Object.keys(options.imageAnnotations ?? {}).map((name) => `annotations.${name}`),
  ];
  const inheritedDefaults = inherited.filter((key) => !replaced.includes(key));
  knownKeys(config, ["toolchain", "entrypoint", "entrypoints", "defaultEntrypoint", "mode", "base", "platforms", "assets", "assetExcludes", "assetMode", "assetMappings", "external", "env", "ports", "user", "workdir", "labels", "annotations", "args", "build", "runtime", "imageName", "enabled", "deps", "sharedDeps", "inheritBaseOciLabels", "depsSource", "nativeRequired"], "bunko");
  if (config.enabled !== undefined && config.enabled !== true) throw new Error("Target is disabled or bunko.enabled is not true");
  const mode = options.mode ?? config.mode ?? "bundle";
  if (mode !== "bundle" && mode !== "compile" && mode !== "source") throw new Error("mode must be bundle, compile or source");
  let external = [...new Set(strings(config.external, "external").map(packageRoot))].sort();
  if (mode === "compile" && external.length) throw new Error("Compile mode currently requires bundled JavaScript dependencies; runtime externals are unsupported");
  const production = { ...object(manifest.dependencies ?? {}, "dependencies"), ...object(manifest.optionalDependencies ?? {}, "optionalDependencies"), ...object(manifest.peerDependencies ?? {}, "peerDependencies") };
  for (const name of external) if (!(name in production)) throw new Error(`External ${name} must be a declared production dependency`);
  const depsSource = options.depsSource ?? config.depsSource ?? "install";
  if (depsSource !== "install" && depsSource !== "vendored") throw new Error("depsSource must be install or vendored");
  const vendored = depsSource === "vendored";
  const nativeRequired = [...new Set(strings(config.nativeRequired, "nativeRequired"))].sort();
  if (nativeRequired.some((name) => !exactPackageName(name))) throw new Error("nativeRequired requires exact package names");
  if (config.nativeRequired !== undefined && !vendored) throw new Error("nativeRequired requires depsSource vendored");
  if (vendored && mode !== "source") throw new Error("depsSource vendored requires mode source");
  if (vendored && workspace) throw new Error("depsSource vendored requires a standalone (non-workspace) target");
  if (vendored && (options.externalDeps || options.externalDepsByTarget)) throw new Error("depsSource vendored cannot use prepared dependency artifacts (--deps-artifact or --deps-map)");
  if (vendored && options.installCache !== undefined) throw new Error("depsSource vendored installs nothing; remove --install-cache");
  if (vendored && options.supplyChainPolicy === "ci") throw new Error("--supply-chain-policy ci requires lock-verified dependencies; depsSource vendored packages host-supplied dependency bytes");
  // Vendored dependencies are not resolved from the manifest: they are whatever the supplied tree contains.
  if (mode === "source") external = vendored ? [] : Object.keys(production).sort();
  const deps = object(config.deps ?? {}, "deps");
  knownKeys(deps, ["strategy", "allowIgnoredScripts", "undeclaredImports", "acknowledgedImports"], "deps");
  const allowIgnoredScripts = [...new Set(strings(deps.allowIgnoredScripts, "deps.allowIgnoredScripts"))].sort();
  if (allowIgnoredScripts.some((name) => packageRoot(name) !== name)) throw new Error("deps.allowIgnoredScripts requires exact package names");
  const undeclaredImports = deps.undeclaredImports ?? "warn";
  if (undeclaredImports !== "warn" && undeclaredImports !== "error" && undeclaredImports !== "strict" && undeclaredImports !== "off") throw new Error("deps.undeclaredImports must be warn, error, strict or off");
  const acknowledged = acknowledgedImports(deps.acknowledgedImports);
  if (config.inheritBaseOciLabels !== undefined && typeof config.inheritBaseOciLabels !== "boolean") throw new Error("inheritBaseOciLabels must be boolean");
  if (config.sharedDeps !== undefined && typeof config.sharedDeps !== "boolean") throw new Error("sharedDeps must be boolean");
  const depsStrategy = options.depsStrategy ?? deps.strategy ?? (options.sharedDeps ? "closure" : "production");
  if (depsStrategy !== "production" && depsStrategy !== "closure") throw new Error("deps.strategy must be production or closure");
  if (vendored && (depsStrategy !== "production" || options.sharedDeps || config.sharedDeps)) throw new Error("depsSource vendored requires deps.strategy production without sharedDeps");
  if (vendored && allowIgnoredScripts.length) throw new Error("depsSource vendored runs and audits no install scripts; remove deps.allowIgnoredScripts");
  if (vendored && (deps.undeclaredImports !== undefined || deps.acknowledgedImports !== undefined)) throw new Error("depsSource vendored performs no undeclared-import analysis; remove deps.undeclaredImports and deps.acknowledgedImports");
  if (mode === "source" && (depsStrategy !== "production" || options.sharedDeps || config.sharedDeps)) throw new Error("Source mode requires production dependencies without sharedDeps");
  const build = config.build === undefined ? {} : object(config.build, "build");
  if (mode === "source" && (Object.keys(build).length || Object.keys(options.define ?? {}).length)) throw new Error("Source mode does not accept bundler build settings or invocation defines");
  knownKeys(build, ["minify", "sourcemap", "define", "bytecode", "target", "allowUnresolved", "alias", "packageFiles", "moduleLocations", "packageResolves", "trim", "aot", "aotWarnings"], "build");
  const moduleLocations = options.moduleLocations ?? build.moduleLocations ?? "warn";
  if (moduleLocations !== "warn" && moduleLocations !== "error") throw new Error("build.moduleLocations must be warn or error");
  const packageResolves = build.packageResolves ?? "warn";
  if (packageResolves !== "warn" && packageResolves !== "error") throw new Error("build.packageResolves must be warn or error");
  const aotWarnings = build.aotWarnings ?? "warn";
  if (aotWarnings !== "warn" && aotWarnings !== "error" && !(Array.isArray(aotWarnings) && aotWarnings.length > 0 && aotWarnings.length <= 256 && aotWarnings.every((code) => typeof code === "string" && /^TS\d{1,9}$/.test(code)))) throw new Error("build.aotWarnings must be warn, error or a list of compiler codes such as TS100064");
  if (build.aotWarnings !== undefined && !build.aot) throw new Error("build.aotWarnings requires build.aot");
  if (build.allowUnresolved !== undefined && (!Array.isArray(build.allowUnresolved) || !build.allowUnresolved.every((value) => typeof value === "string" && !/[\x00-\x1f]/.test(value)))) throw new Error("build.allowUnresolved must be an array of specifier patterns");
  const alias = build.alias === undefined ? undefined : stringMap(build.alias, "build.alias");
  for (const [specifier, path] of Object.entries(alias ?? {})) {
    // An exact bare specifier: a package or one of its subpaths. Relative, absolute and builtin imports stay with the bundler.
    if (specifier.length > 512 || !/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+(?:\/[^\x00-\x1f\\]*[^\x00-\x1f\\/])?$/.test(specifier) || specifier.startsWith(".") || isBuiltin(specifier)) throw new Error(`build.alias key ${JSON.stringify(specifier)} must be a package specifier such as "pkg" or "@scope/pkg/file"; builtin, relative and absolute imports cannot be aliased`);
    if (external.includes(packageRoot(specifier))) throw new Error(`build.alias cannot replace ${JSON.stringify(specifier)}: its package is in bunko.external and stays in node_modules`);
    if (!path.startsWith("./") || /[\x00-\x1f\\]/.test(path) || path.split("/").some((part, index) => index > 0 && (part === "" || part === "." || part === "..")) || !/\.[cm]?[jt]sx?$/.test(path)) throw new Error(`build.alias value for ${JSON.stringify(specifier)} must be a JavaScript or TypeScript file inside the project, written as "./path/file.js"`);
  }
  const packageFiles = build.packageFiles === undefined ? undefined : object(build.packageFiles, "build.packageFiles");
  for (const [name, paths] of Object.entries(packageFiles ?? {})) {
    // A package name, not a subpath: the whole installed directory is what its module-relative code locates.
    if (name.length > 214 || !/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/.test(name) || name.startsWith(".") || isBuiltin(name)) throw new Error(`build.packageFiles key ${JSON.stringify(name)} must be a package name such as "pkg" or "@scope/pkg"`);
    if (external.includes(name)) throw new Error(`build.packageFiles cannot relocate ${JSON.stringify(name)}: it is in bunko.external and keeps its files in node_modules`);
    if (!Array.isArray(paths) || paths.length > 256 || !paths.every((path) => typeof path === "string" && path.length > 0 && path.length <= 1024 && !/[\x00-\x1f\\]/.test(path) && !path.startsWith("/") && path.split("/").every((part) => part !== "" && part !== "." && part !== ".."))) throw new Error(`build.packageFiles value for ${JSON.stringify(name)} must be a list of paths inside the package, such as ["build/protos", "package.json"], or [] to relocate its references without shipping files`);
  }
  if (build.bytecode !== undefined && build.bytecode !== false) throw new Error("Bytecode is not supported");
  if (build.minify !== undefined && typeof build.minify !== "boolean") throw new Error("build.minify must be boolean");
  if (build.trim !== undefined && typeof build.trim !== "boolean") throw new Error("build.trim must be boolean");
  if (build.trim && mode !== "compile") throw new Error("build.trim requires compile mode");
  if (build.aot !== undefined && typeof build.aot !== "boolean") throw new Error("build.aot must be boolean");
  if (build.aot && mode !== "compile") throw new Error("build.aot requires compile mode");
  if (build.sourcemap !== undefined && !["none", "external"].includes(String(build.sourcemap))) throw new Error("Supported sourcemaps: none, external");
  if (mode === "compile" && build.sourcemap && build.sourcemap !== "none") throw new Error("Compile mode does not support external sourcemaps");
  const runtime = config.runtime === undefined ? {} : object(config.runtime, "runtime");
  knownKeys(runtime, ["caCertificates", "systemCaTrust", "args", "bunPath", "libc", "cpu", "inject", "kind", "node", "nodePath"], "runtime");
  const kind = runtimeKind(options.runtimeKind ?? runtime.kind);
  if (build.target !== undefined && build.target !== kind) throw new Error("build.target must match runtime.kind");
  if (kind === "node" && (mode === "compile" || options.runtimeInject || runtime.inject || runtime.bunPath !== undefined)) throw new Error("Node runtime does not support compile, runtime injection or runtime.bunPath");
  if (kind === "bun" && (runtime.node !== undefined || runtime.nodePath !== undefined)) throw new Error("runtime.node and runtime.nodePath require runtime.kind node");
  // Relocated resolves are computed with Bun's resolver conditions; a Node runtime would pick other entries.
  if (kind === "node" && packageFiles && Object.keys(packageFiles).length) throw new Error("build.packageFiles is not supported with runtime.kind node");
  const nodeVersion = kind === "node" ? nodeMajor(runtime.node, object(manifest.engines ?? {}, "engines").node, options.base ?? process.env.BUNKO_DEFAULT_BASE ?? optionalString(config.base, "base"), options.baseLayout) : undefined;

  const runtimeCAs = strings(runtime.caCertificates, "runtime.caCertificates").map((path) => relativePath(path, "runtime CA path"));
  if (runtimeCAs.length > 16 || runtimeCAs.some((path) => /[?*\[\]{}]/.test(path))) throw new Error("runtime.caCertificates accepts at most sixteen exact relative paths");
  if (runtime.systemCaTrust !== undefined && typeof runtime.systemCaTrust !== "boolean") throw new Error("runtime.systemCaTrust must be boolean");
  if (runtime.systemCaTrust && !runtimeCAs.length) throw new Error("runtime.systemCaTrust requires runtime.caCertificates");
  const runtimeArgs = (kind === "node" ? nodeArguments : mode === "compile" ? compileRuntimeArgs : validateRuntimeArgs)(options.runtimeArgs === undefined ? strings(runtime.args, "runtime.args") : strings(options.runtimeArgs, "runtimeArgs"));
  const runtimeInject = options.runtimeInject ?? runtime.inject;
  if (runtimeInject !== undefined && runtimeInject !== "release") throw new Error("runtime.inject must be release");
  if (runtimeInject && mode === "compile") throw new Error("Runtime injection requires bundle mode or source mode");
  if (runtimeInject && !(options.base ?? process.env.BUNKO_DEFAULT_BASE ?? config.base) && !options.baseLayout) throw new Error("Runtime injection requires an explicit base or base layout");
  const libc = runtimeLibc(options.runtimeLibc ?? runtime.libc);
  const cpu = runtimeCpu(options.runtimeCpu ?? runtime.cpu);
  // The setting selects a verified release archive, so it means nothing where bunko supplies no runtime.
  if ((options.runtimeCpu ?? runtime.cpu) !== undefined && mode !== "compile" && !runtimeInject) throw new Error("runtime.cpu requires compile mode or runtime injection; other builds run the base image's Bun");
  const env = stringMap(config.env, "env");
  if (!Object.keys(env).every((key) => /^[A-Za-z_][A-Za-z0-9_]*$/.test(key))) throw new Error("Invalid environment variable name");
  const labels = { ...stringMap(config.labels, "labels"), ...stringMap(options.imageLabels, "image labels") };
  const annotations = { ...stringMap(config.annotations, "annotations"), ...stringMap(options.imageAnnotations, "image annotations") };
  if (Object.keys(annotations).some((key) => !key || /[\x00-\x1f]/.test(key) || key.startsWith("org.bunko.") || ["org.opencontainers.image.ref.name", "org.opencontainers.image.base.name", "org.opencontainers.image.base.digest"].includes(key))) throw new Error("Invalid or reserved image annotation key");
  if (Object.keys(labels).some((key) => !key || /[\x00-\x1f]/.test(key) || key.startsWith("org.bunko.") || ["org.opencontainers.image.created", "org.opencontainers.image.revision"].includes(key))) throw new Error("Cannot override bunko's reserved labels");
  const entrypoints = config.entrypoints === undefined ? undefined : stringMap(config.entrypoints, "entrypoints");
  let defaultEntrypoint = optionalString(config.defaultEntrypoint, "defaultEntrypoint");
  if (defaultEntrypoint && !entrypoints) throw new Error("defaultEntrypoint requires entrypoints");
  if (entrypoints) {
    const names = Object.keys(entrypoints).sort();
    if (!names.length || names.some((name) => !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(name)) || new Set(names.map((name) => name.toLowerCase())).size !== names.length) throw new Error("entrypoints requires unique names containing letters, numbers, underscores or hyphens");
    if (config.entrypoint !== undefined) throw new Error("Use entrypoint or named entrypoints, not both");
    // Compile mode emits one executable, so name the single-entry form or the way to split several.
    if (mode === "compile") throw new Error(`Named entrypoints require bundle mode or source mode; ${names.length === 1 ? `compile mode takes a single file: replace entrypoints${defaultEntrypoint ? " and defaultEntrypoint" : ""} with "entrypoint": ${JSON.stringify(entrypoints[names[0]!])}` : "compile mode takes a single \"entrypoint\": build each one as its own compile-mode target, or dispatch on process.argv inside one entrypoint"}`);
    defaultEntrypoint ??= names.length === 1 ? names[0] : undefined;
    if (!defaultEntrypoint || !Object.hasOwn(entrypoints, defaultEntrypoint)) throw new Error("Select a defaultEntrypoint from entrypoints");
    const outputs = new Set<string>();
    for (const name of names) {
      const path = relativePath(entrypoints[name]!, "entrypoint");
      if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(path)) throw new Error("Entrypoint must be a JavaScript or TypeScript file");
      const file = await realpath(join(directory, path)).catch(() => { throw new Error(`Missing named entrypoint: ${name}`); });
      if (relative(directory, file).startsWith("..") || !(await stat(file)).isFile()) throw new Error("Entrypoint must be a file inside the project");
      const output = (mode === "source" ? path : path.replace(/\.[^.]+$/, ".js")).toLowerCase();
      if (outputs.has(output)) throw new Error("Named entrypoints have colliding output paths (case-insensitive)");
      outputs.add(output); entrypoints[name] = path;
    }
  }
  let entrypoint = entrypoints ? entrypoints[defaultEntrypoint!] : optionalString(config.entrypoint, "entrypoint");
  if (!entrypoint && manifest.bin !== undefined) {
    if (typeof manifest.bin === "string") entrypoint = optionalString(manifest.bin, "bin");
    else {
      const bins = Object.values(object(manifest.bin, "bin"));
      if (bins.length !== 1) throw new Error("Multiple bin entries require bunko.entrypoint");
      entrypoint = optionalString(bins[0], "bin entry");
    }
  }
  entrypoint ??= optionalString(manifest.module, "module") ?? optionalString(manifest.main, "main");
  if (!entrypoint) {
    for (const candidate of ["src/index.ts", "index.ts"]) {
      if (await Bun.file(join(directory, candidate)).exists()) { entrypoint = candidate; break; }
    }
  }
  if (!entrypoint) throw new Error("No entrypoint found; set package.json bunko.entrypoint");
  entrypoint = relativePath(entrypoint, "entrypoint");
  if (!/\.(?:[cm]?[jt]s|[jt]sx)$/.test(entrypoint)) throw new Error("Entrypoint must be a JavaScript or TypeScript file");
  const resolvedEntry = await realpath(join(directory, entrypoint));
  if (relative(directory, resolvedEntry).startsWith("..") || !(await stat(resolvedEntry)).isFile()) throw new Error("Entrypoint must be a file inside the project");
  const platforms = strings(config.platforms, "platforms");
  const selectedPlatform = options.platform ?? process.env.BUNKO_DEFAULT_PLATFORMS ?? (platforms.length ? platforms.join(",") : (options.local || options.kind) ? localPlatform() : "linux/amd64");
  const selected = selectedPlatform.split(",").map((value) => platform(value.trim()));
  if (new Set(selected.map((p) => p.architecture)).size !== selected.length) throw new Error("Duplicate target platform");
  selected.sort((a, b) => a.architecture.localeCompare(b.architecture));
  if (options.noIndex && selected.length !== 1) throw new Error("--no-index requires a single platform");
  if ((options.local || options.kind || options.tarball) && selected.length !== 1) throw new Error("Local/kind/tarball output requires a single platform");
  const name = optionalString(config.imageName, "imageName") ?? optionalString(manifest.name, "package name")?.replace(/^@/, "").replaceAll("/", "-") ?? basename(directory);
  if (!/^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/.test(name)) throw new Error("Invalid image name; set bunko.imageName");
  let ports: number[] | undefined;
  if (config.ports !== undefined) {
    if (!Array.isArray(config.ports) || !config.ports.every((port) => Number.isInteger(port) && port >= 1 && port <= 65535)) throw new Error("ports must contain integers from 1 to 65535");
    ports = [...new Set(config.ports as number[])].sort((a, b) => a - b);
  }
  const workdir = absolutePath(optionalString(config.workdir, "workdir") ?? "/app", "workdir");
  let dataPath: string | undefined;
  try {
    const info = await lstat(join(directory, "bunkodata"));
    if (!info.isDirectory() || info.isSymbolicLink()) throw new Error("bunkodata must be a real directory");
    dataPath = `${workdir}/bunkodata`;
    if (env.BUNKO_DATA_PATH !== undefined && env.BUNKO_DATA_PATH !== dataPath) throw new Error("BUNKO_DATA_PATH is reserved when bunkodata exists");
    env.BUNKO_DATA_PATH = dataPath;
  } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
  if (kind === "node" && mode === "source" && Object.values(entrypoints ?? { default: entrypoint }).some((path) => !/\.[cm]?js$/.test(path))) throw new Error("Node source mode requires JavaScript entrypoints; prebuild TypeScript or use bundle mode");
  const runtimePath = kind === "node" ? absolutePath(nodePath(options.base ?? process.env.BUNKO_DEFAULT_BASE ?? optionalString(config.base, "base"), options.baseLayout, runtime.nodePath, libc), "runtime.nodePath") : absolutePath(optionalString(runtime.bunPath, "runtime.bunPath") ?? "/usr/local/bin/bun", "runtime.bunPath");
  if (runtimeInject && (runtimePath === workdir || ["node_modules", ".bunko-workspace", ".bunko-deps"].some((part) => runtimePath === `${workdir}/${part}` || runtimePath.startsWith(`${workdir}/${part}/`)))) throw new Error("Runtime injection overlaps an application dependency namespace");
  return {
    inheritBaseOciLabels: config.inheritBaseOciLabels as boolean | undefined, allowIgnoredScripts, undeclaredImports, acknowledgedImports: acknowledged,
    runtimeCAs, runtimeSystemCaTrust: runtime.systemCaTrust === true,
    assetExcludes: strings(config.assetExcludes, "assetExcludes").map((pattern) => relativePath(pattern, "asset exclusion")), assetMode: assetMode(config.assetMode),
    inheritedDefaults, runtimeArgs, toolchainRequirements: toolchainRequirements([...workspace ? [workspace.packages[0]!.manifest] : [], manifest], config.toolchain, workspace ? ["package.json", join(relative(workspace.directory, directory), "package.json")] : []),
    ...(vendored ? { depsSource: "vendored" as const, nativeRequired } : {}),
    mode, moduleLocations, packageResolves, aotWarnings: aotWarnings as "warn" | "error" | string[], directory, manifestText, workspace, targetPath: workspace ? relative(workspace.directory, directory) : "", name, entrypoint, entrypoints, defaultEntrypoint, platform: selected[0]!, platforms: selected, external, depsStrategy,
    base: options.base ?? process.env.BUNKO_DEFAULT_BASE ?? optionalString(config.base, "base"),
    workdir, dataPath, annotations,
    ...(kind === "node" ? { runtimeKind: "node" as const, nodeVersion } : {}),
    runtimeLibc: libc, runtimeCpu: cpu,
    runtimeInject: runtimeInject as "release" | undefined,
    bunPath: runtimePath,
    user: validateUser(optionalString(options.imageUser, "image user") ?? optionalString(config.user, "user")), env, labels, ports,
    args: strings(config.args, "args"),
    assetMappings: assetMappings(config.assetMappings),
    assets: [...new Set([...strings(config.assets, "assets").map((p) => relativePath(p, "assets pattern")), ...(dataPath ? ["bunkodata"] : [])])],
    build: { ...(alias && Object.keys(alias).length ? { alias } : {}), ...(packageFiles && Object.keys(packageFiles).length ? { packageFiles: packageFiles as Record<string, string[]> } : {}), allowUnresolved: build.allowUnresolved as string[] | undefined, minify: build.minify as boolean | undefined ?? true, sourcemap: build.sourcemap as "none" | "external" | undefined ?? "none", define: { ...stringMap(build.define, "build.define"), ...stringMap(options.define, "define") }, ...(build.trim ? { trim: true as const } : {}), ...(build.aot ? { aot: true as const } : {}) },
  };
}
