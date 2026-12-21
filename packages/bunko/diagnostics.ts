import { checkNodeApplication } from "./node-syntax.ts";
import { nodeBase } from "./node-runtime.ts";
import { mkdtemp } from "../runtime/invocation.ts";
import { tmpdir } from "node:os";
import { publicAssetMapping } from "./asset-contexts.ts";
import { configurationPlan } from "./configuration-plan.ts";
import { lstat, rm } from "node:fs/promises";
import { snapshot } from "./files.ts";
import { requiredInputs } from "./ignore.ts";
import { assertToolchain, type ToolchainRequirements } from "./toolchain-policy.ts";
import { inspectAssetMappings, normalizeAssetContexts, type AssetMapping } from "./asset-contexts.ts";
import { join } from "node:path";
import { VERSION, type BuildOptions } from "./config.ts";
import { dependencyPlan } from "./deps.ts";
import { selectToolchain } from "./toolchain.ts";
import type { FileMode } from "../oci/tar.ts";
import type { Platform } from "../oci/types.ts";
import { VendoredCapture, vendoredInstallInputs } from "./vendored.ts";

/** One selected target as reported by check-config and doctor. Rendered by diagnostics-format.ts. */
export interface DiagnosticTarget {
  runtimeKind?: "node";
  nodeVersion?: string;
  sourceTypeScript?: false;
  inheritedDefaults: string[];
  lockfileVersion?: number;
  entrypoints?: Record<string, string>;
  defaultEntrypoint?: string;
  assetMappings: AssetMapping[];
  assetInputs: { entries: number; contexts: string[]; external: number };
  name: string;
  path: string;
  entrypoint: string;
  mode: "bundle" | "compile" | "source";
  platforms: Platform[];
  dependencyStrategy: "production" | "closure";
  depsSource: "install" | "vendored";
  /** depsSource vendored only: what is ignored and which analyses a build does not perform for the supplied tree. */
  vendored?: { nativeRequired: string[]; ignoredInputs: string[]; undeclaredImports: "not-performed"; moduleLocations: "not-performed" };
  external: string[];
  base?: string;
  user?: string;
  ports?: number[];
  workdir: string;
  runtimePath: string;
  runtimeInjection?: "release";
  runtimeLibc: "glibc" | "musl";
  /** Present only for the non-default x64 release build. */
  runtimeCpu?: "modern";
  assets: string[];
  runtimeCertificateCount: number;
  runtimeSystemCaTrust: boolean;
  explicitAssetsOverrideGitignore: boolean;
  assetExcludes: string[];
  assetMode?: FileMode;
  toolchainRequirements: ToolchainRequirements;
  runtimeArgumentCount: number;
  environmentKeys: string[];
  defineKeys: string[];
  unmatchedAllowances: string[];
}

/** Offline configuration diagnostics. Never expose env, define or npmrc values. */
export async function checkConfig(options: BuildOptions) {
  const contexts = normalizeAssetContexts(options.assetContexts);
  const { discovered: discovery, projects: selected } = await configurationPlan(options);
  if (options.deep) {
    const assetExclusions: string[] = [], explicitAssets = new Set<string>();
    // Use the same union policy as build's shared snapshot, including mixed modes.
    const required = await requiredInputs(discovery.directory, selected, [], assetExclusions, explicitAssets);
    for (const project of selected) for (const entry of Object.values(project.entrypoints ?? { default: project.entrypoint })) {
      const info = await lstat(join(project.directory, entry)).catch(() => undefined);
      if (!info?.isFile() || info.isSymbolicLink()) throw new Error(`Entrypoint must be a regular file: ${entry}`);
    }
    const nodeTargets = selected.filter((p) => p.runtimeKind === "node");
    const directory = nodeTargets.length ? await mkdtemp(join(tmpdir(), "bunko-node-diagnostics-")) : "";
    try {
      await snapshot(discovery.directory, directory, [], undefined, selected.filter((project) => project.dataPath).map((project) => join(project.targetPath, "bunkodata")), required, assetExclusions, selected.some((project) => project.mode === "source"), explicitAssets, !directory,
        selected.some((project) => project.depsSource === "vendored") ? new VendoredCapture() : undefined);
      for (const project of nodeTargets) await checkNodeApplication(join(directory, project.targetPath), Object.values(project.entrypoints ?? { default: project.entrypoint }), project.mode === "source");
    } finally { if (directory) await rm(directory, { recursive: true, force: true }); }
  }
  const projects: DiagnosticTarget[] = [];
  for (const [index, project] of selected.entries()) {
    const target = discovery.targets[index]!;
    // The project directory is a working tree, not a build snapshot, so the plan is
    // taken without workspace source digests: hashing members here walked files no
    // build packages (node_modules, .git, ignored and asset-excluded paths) and failed
    // on the symlinks bun install leaves behind. --deep validates the source tree with
    // the build's own walker below, which is the only place the exclusions are known.
    // A vendored target reads no lock or npm configuration; a present bun.lock is reported as ignored.
    const vendored = project.depsSource === "vendored";
    const plan = vendored ? { lock: undefined } : await dependencyPlan(project, discovery.directory, false, undefined, false);
    // Every root install input a vendored build ignores is reported when present.
    const ignoredInputs = vendored ? (await Promise.all(vendoredInstallInputs.map(async (name) => await lstat(join(discovery.directory, name)).then(() => name, () => undefined)))).filter((name): name is string => Boolean(name)) : [];
    const assetInputs = await inspectAssetMappings(project.assetMappings, contexts, options.deep);
    const locked = lockedPackageNames(plan.lock), unmatchedAllowances = (project.allowIgnoredScripts ?? []).filter((name) => !locked.has(name));
    projects.push({ inheritedDefaults: project.inheritedDefaults, lockfileVersion: plan.lock?.lockfileVersion as number | undefined, entrypoints: project.entrypoints, defaultEntrypoint: project.defaultEntrypoint, assetMappings: project.assetMappings.map(publicAssetMapping), assetInputs, name: project.name, path: target.path || ".", entrypoint: project.entrypoint, mode: project.mode,
      platforms: project.platforms, dependencyStrategy: project.depsStrategy, depsSource: vendored ? "vendored" : "install",
      ...(vendored ? { vendored: { nativeRequired: project.nativeRequired ?? [], ignoredInputs, undeclaredImports: "not-performed" as const, moduleLocations: "not-performed" as const } } : {}), external: project.external, base: project.base ?? (project.runtimeKind === "node" ? nodeBase(project.nodeVersion!, project.runtimeLibc) : undefined), user: project.user, ports: project.ports,
      ...(project.runtimeKind === "node" ? { runtimeKind: "node" as const, nodeVersion: project.nodeVersion, sourceTypeScript: false as const } : {}), workdir: project.workdir, runtimePath: project.bunPath, runtimeInjection: project.runtimeInject, runtimeLibc: project.runtimeLibc, ...(project.runtimeCpu === "modern" ? { runtimeCpu: "modern" as const } : {}), assets: project.assets,
      runtimeCertificateCount: project.runtimeCAs.length, runtimeSystemCaTrust: project.runtimeSystemCaTrust, explicitAssetsOverrideGitignore: project.mode === "source", assetExcludes: project.assetExcludes, assetMode: project.assetMode, toolchainRequirements: project.toolchainRequirements, runtimeArgumentCount: project.runtimeArgs.length,
      environmentKeys: Object.keys(project.env).sort(), defineKeys: Object.keys(project.build.define).sort(), unmatchedAllowances });
  }
  return { schemaVersion: 1, status: "valid", depth: options.deep ? "deep" : "configuration", bunko: VERSION, workspace: Boolean(discovery.workspace), targets: projects,
    unchecked: [...(options.deep ? ["remote image/URL asset contents (not fetched); future generated outputs"] : ["project asset availability and generated build outputs"]), "asset collisions with bundled output and runtime dependencies", "source syntax, bundling and module-relative runtime file access", "dependency installation and native compatibility",
      ...(selected.some((project) => project.depsSource === "vendored") ? ["vendored dependencies: undeclared-import and module-location analysis are not performed; package metadata is self-reported and not lock-verified"] : []), "base image runtime", "registry credentials and connectivity"] };
}

/** Resolved package names in a validated bun.lock; an allowance naming none of them is probably a typo. */
function lockedPackageNames(lock: Record<string, unknown> | undefined): Set<string> {
  const names = new Set<string>();
  for (const record of Object.values(lock?.packages && typeof lock.packages === "object" ? lock.packages as Record<string, unknown> : {})) {
    const id = Array.isArray(record) && typeof record[0] === "string" ? record[0] : "";
    names.add(id.includes("@workspace:") ? id.split("@workspace:")[0]! : id.slice(0, id.lastIndexOf("@")));
  }
  return names;
}

export async function doctor(options: BuildOptions) {
  const config = await checkConfig(options), toolchain = await selectToolchain(options.bunPath);
  for (const project of config.targets) assertToolchain(project.toolchainRequirements, toolchain);
  return { ...config, toolchain: { version: toolchain.version, revision: toolchain.revision, path: toolchain.path },
    host: { os: process.platform, architecture: process.arch, runtime: Bun.version },
    optionalTools: Object.fromEntries(["docker", "kubectl", "cosign", "gpgv"].map((name) => [name, Boolean(Bun.which(name === "cosign" ? options.cosignPath ?? name : name))])),
    advice: ["Use check-base --run to verify a base in Docker.", "Use build --push=false --oci-layout DIR for a complete local build check."] };
}
