import { sharedBlobs } from "../oci/shared-blobs.ts";
import { assertFormatVersion, type PersistedFormat } from "../compatibility/formats.ts";
import { cleanupAfterTasks, retainScratch, throwIfCancelled } from "../runtime/invocation.ts";
import { runtimePreparation } from "./runtime-preparation.ts";
import { copyTree } from "../runtime/copy.ts";
import { checkNodeLayers } from "./node-graph.ts";
import { prepareSigning, signingMode, signConfiguredImages, type PreparedSigning, type SigningMetadata } from "./keyless.ts";
import { checkNodeApplication } from "./node-syntax.ts";
import { nodeBase, assertNodeExecutable } from "./node-runtime.ts";
import { buildEvidence } from "./sbom-evidence.ts";
import { assertBaseLibc, assertNativeLibc } from "./libc.ts";
import { configurationPlan } from "./configuration-plan.ts";
import { mkdtemp, cleanupMkdtemp } from "../runtime/invocation.ts";
import { baseCapabilities } from "./base-capabilities.ts";
import { imageSizeSummary } from "./image-size.ts";
import { cacheLocations, canonicalCachePath } from "./cache-backend-options.ts";
import { assertCosign } from "./cosign.ts";
import { gitLabels, revisionTag, validateGitMetadataOptions } from "./source-metadata.ts";
import { buildParameters } from "./build-parameters.ts";
import { runtimeCAEnvironment, runtimeCA, assertBaseDataPaths, assertBaseWorkdir, type RuntimeCA } from "./runtime-ca.ts";
import { assetPolicy } from "./asset-policy.ts";
import { assertToolchain } from "./toolchain-policy.ts";
import { sourceApplication } from "./source-application.ts";
import { offlineOptions } from "./offline.ts";
import { installNetworkEnvironment, npmCertificate } from "./install-network.ts";
import { installCachePath } from "./install-cache.ts";
import { downloadRuntime, runtimeCachePath, type InjectedRuntime } from "./runtime-download.ts";
import { applyLayers, assertRuntimeBase, baseFilesystem, injectedLayer, type BaseFilesystem } from "./runtime-layer.ts";
import { locationHint, locationMessage, resolveMessage, type LocationDiagnostics } from "./location-diagnostics.ts";
import { aotFailures, aotSummary, type AotDiagnostics } from "./aot-diagnostics.ts";
import { imageMapping, normalizeAssetContexts, stageAssetMappings, type AssetMaterial } from "./asset-contexts.ts";
import { assetCachePath } from "./asset-cache.ts";
import { validateCacheOptions } from "./cache-options.ts";
import { supplyChainOptions } from "./policy.ts";
import { baseInventory } from "./metadata.ts";
import { builderIdentity } from "./identity.ts";
import { requiredInputs } from "./ignore.ts";
import { targetInputs } from "./inputs.ts";
import { metric } from "./telemetry.ts";
import { phase } from "./progress.ts";
import { referenceOutput, writeReferences, localImageReference } from "./references.ts";
import { cp, lstat, mkdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { BlobStore } from "../oci/blob-store.ts";
import { registryCredentials } from "../oci/credential-sources.ts";
import { redactErrorMessage } from "./install-diagnostics.ts";
import { assertFileAvailable, exportDockerArchive, loadArchive } from "../oci/archive.ts";
import { canonicalJSON, sha256 } from "../oci/digest.ts";
import { assembleImage, isRootUser, nonrootUser } from "../oci/image.ts";
import { assertOutputAvailable, canonicalOutput, exportLayout, exportLayouts } from "../oci/layout.ts";
import { accumulate, Publisher, PublicationError, repository, repositoryName, type Publication } from "../oci/publish.ts";
import { LayoutSource, RegistrySource, resolveBase } from "../oci/source.ts";
import { packLayer } from "../oci/tar.ts";
import { media, type BaseImage, type Descriptor, type Digest, type Layer, type Platform } from "../oci/types.ts";
import { epoch, loadProject, VERSION, type BuildOptions, type Project } from "./config.ts";
import { platformKey } from "./platforms.ts";
import { assetEntries, assertNoLayerCollision, fileEntries, hashFile, snapshot, OUTPUT_DIRECTORY } from "./files.ts";
import { bunDeprecation, deprecatedBunVersion } from "./bun-version.ts";
/** Log sinks that already carried the Bun 1.3 toolchain notice; a sink belongs to one invocation. */
const toolchainNoticed = new WeakSet<(message: string) => void>();
import { bundle, selectToolchain, unresolvedBundleImport, type Toolchain } from "./toolchain.ts";
import { assertLockToolchain, buildDependencyFilters, bundleOutsideBuildScope, dependencyInputs, dependencyPlan, installDependencies, runtimeEntries, type InventoryEntry, type NativeBinary, type DependencyPlan } from "./deps.ts";
import { workspaceAt } from "./workspace.ts";
import { byteSize, closureCoversTarget, closureDuplicates, dependencyClosure, closureDirectory, closurePlanInputs, closureStrategy, type ClosureDuplicate, type ClosurePackage } from "./closure.ts";
import { workspaceRuntime, workspaceDirectory } from "./workspace-runtime.ts";
import { acknowledgedImportSummary, acknowledgedImports, applyAcknowledgements, optionalImportMessage, undeclaredImportLimit, undeclaredImportMessage, undeclaredImportPolicy, unusedAcknowledgementMessage, type UndeclaredImport } from "./undeclared-imports.ts";
import { assetInputs, cacheKey, cachePolicies, cacheWriter, closurePlanLayout, LayerCache, packFormat, type CacheRecord, type CacheEvent, type CacheExportEvent, type ClosurePlanRecord } from "./cache.ts";
import { readBaseInspection, writeBaseInspection } from "./base-inspect.ts";
import { vendoredApplicationFormat, vendoredDependencies, vendoredInstallInputs, vendoredOriginLabel, vendoredPlan, vendoredPolicy, VendoredCapture, type DanglingLink, type VendoredPlatformReport } from "./vendored.ts";

import { mapJobs } from "./concurrency.ts";
import { SyntaxCache } from "./syntax-cache.ts";
import { importDependencies } from "./external-deps.ts";
import { artifact, publishArtifacts, type Artifact } from "../oci/artifacts.ts";
import { spdx, provenance, sbomType, provenanceType, signImages, verifyImage } from "./attest.ts";

export interface PlatformResult {
  nodeRuntime?: { version: string; path: string; verified: false };
  baseCapabilities?: ReturnType<typeof baseCapabilities>;
  runtimeCA?: RuntimeCA;
  runtime?: InjectedRuntime;
  compileRuntime?: Omit<InjectedRuntime, "path">;
  locations?: LocationDiagnostics;
  /** build.aot only: the ahead-of-time compiler's warnings, replayed from the application cache on a hit. */
  aotWarnings?: AotDiagnostics;
  baseInventory?: { described: string[]; namespace: string; digest: Digest; artifactDigest: Digest; reference: string };
  entrypoints?: Record<string, string>;
  bundledInventory?: InventoryEntry[];
  /** Closure strategy only: the packaged instances with their uncompressed sizes and the versions the closure carries more than once. */
  closure?: { bytes: number; files: number; packages: ClosurePackage[]; duplicates: ClosureDuplicate[] };
  dependencyArtifact?: Digest;
  /** depsSource vendored only: what the platform filter omitted and what nativeRequired resolved. */
  vendored?: VendoredPlatformReport;
  platform: Platform; manifest: Descriptor; config: Descriptor; layers: Layer[];
  baseDigest: Digest; inventory: InventoryEntry[]; native: NativeBinary[];
}
export interface BuildResult {
  signing?: SigningMetadata;
  schemaVersion: 2;
  defaultEntrypoint?: string;
  builder?: Awaited<ReturnType<typeof builderIdentity>>;
  mode?: "bundle" | "compile" | "source";
  /** Present only for host-supplied dependencies, which no lockfile verifies. */
  depsSource?: "vendored";
  vendored?: { danglingLinks: DanglingLink[] };
  timings?: { phase: string; platform?: string; status: string; durationMs: number }[];
  syntaxValidation?: { parsed: number; reused: number; bytes: number };
  supplyChain?: { status: "prepared" | "attaching" | "signing" | "complete" };
  attestations?: { subject: Descriptor; manifest: Descriptor }[];
  target: string;
  imageRepository?: string;
  buildParameters?: ReturnType<typeof buildParameters>;
  targetPath?: string;
  layout?: string;
  tarball?: string;
  localReference?: string;
  platform: string;
  root: Descriptor;
  manifest: Descriptor;
  config: Descriptor;
  sourceDigest: Digest;
  runtimeCA?: RuntimeCA;
  assetMaterials?: AssetMaterial[];
  baseDigest: Digest;
  baseRuntimeVerified: false;
  toolchain: { version: string; revision: string; digest?: string };
  layers: Layer[];
  images: PlatformResult[];
  cache: CacheEvent[];
  cacheExports?: CacheExportEvent[];
  publication?: Publication;
  verifiedDeterministic: boolean;
  dryRun: boolean;
}

/** Replace only a recognizable prior Bunko report, never an arbitrary regular input file. */
export async function assertReportWritable(path: string): Promise<void> {
  let info;
  try { info = await lstat(path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  if (!info.isFile()) throw new Error(`Report path is not a regular file: ${path}`);
  let value: Record<string, unknown> | undefined;
  if (info.size <= 32 * 1024 * 1024) {
    try { value = JSON.parse(await readFile(path, "utf8")); } catch { /* Non-report files must stay untouched. */ }
  }
  const formats: Record<string, PersistedFormat> = { build: "build-report", resolve: "resolve-report", apply: "apply-report", rebase: "rebase-report", "base-status": "base-status-report", "push-layout": "push-layout-report" };
  if (value && typeof value.command === "string" && Object.hasOwn(formats, value.command)) assertFormatVersion(formats[value.command]!, value.schemaVersion);
  const status = value?.status === "success" || value?.status === "failed";
  if (value && value.command === undefined && (
    typeof value.target === "string" && Array.isArray(value.images) && value.root && typeof value.root === "object" && "digest" in value.root || status && Array.isArray(value.targets)
  )) assertFormatVersion("build-report", value.schemaVersion);
  const report = value && (
    value.schemaVersion === 2 && typeof value.target === "string" && Array.isArray(value.images) && value.root && typeof value.root === "object" && "digest" in value.root ||
    value.schemaVersion === 3 && status && Array.isArray(value.targets) ||
    value.schemaVersion === 1 && status && ["push-layout", "rebase"].includes(String(value.command)) ||
    value.schemaVersion === 1 && value.command === "base-status" && Array.isArray(value.results) ||
    value.schemaVersion === 4 && status && value.command === "resolve" ||
    value.schemaVersion === 5 && status && value.command === "apply"
  );
  if (!report) throw new Error(`Existing report path does not contain a Bunko report: ${path}`);
}

/** Input roles take precedence even when their bytes happen to resemble a report. */
export async function assertReportNotInput(report: string | undefined, inputs: string[]): Promise<void> {
  if (!report) return;
  for (const input of inputs) {
    const path = await canonicalOutput(input);
    if (report === path || report.startsWith(`${path}/`)) throw new Error(`Report overlaps an input: ${path}`);
  }
}

/** The rename commits the complete report atomically; `written` records paths this invocation has already reported so a later failure handler does not replace them. */
export async function writeReport(path: string, value: unknown, written?: Set<string>) {
  await mkdir(dirname(path), { recursive: true });
  await assertReportWritable(path);
  const temporary = await cleanupMkdtemp(join(dirname(path), ".bunko-report-"));
  try {
    const file = join(temporary, "report.json");
    await writeFile(file, canonicalJSON(value));
    await rename(file, path);
    written?.add(path);
  } finally { await rm(temporary, { recursive: true, force: true }); }
}

/** A secondary report failure must not replace the original build/publication error. */
export async function writeFailureReport(path: string, value: unknown, original: unknown, written?: Set<string>): Promise<void> {
  const sanitize = (item: unknown, key?: string): unknown => {
    if (typeof item === "string") return key && /(?:error|message|detail)/i.test(key) ? redactErrorMessage(item) : item;
    if (Array.isArray(item)) return item.map((child) => sanitize(child, key));
    if (item && typeof item === "object") return Object.fromEntries(Object.entries(item).map(([childKey, child]) => [childKey, sanitize(child, childKey)]));
    return item;
  };
  try { await writeReport(path, sanitize(value), written); }
  catch {
    if (original instanceof Error) {
      try { original.message += " (failure report could not be written)"; } catch { /* Preserve immutable errors too. */ }
    }
  }
}

/** Reports undeclared-import findings once per closure and platform, and applies the strictest selected policy. */
function reportUndeclaredImports(undeclared: UndeclaredImport[], optionalUndeclared: UndeclaredImport[], projects: Project[], notice: string, announced: Set<string>, iteration: number, log: (message: string) => void): void {
  const policy = undeclaredImportPolicy(projects);
  // `off` scans nothing, so there is neither a finding to filter nor an acknowledgement that can be called stale.
  if (policy === "off") return;
  // Acknowledged findings are removed here, on the findings the closure carries: the projection and every key are unaware of them.
  const report = applyAcknowledgements(undeclared, optionalUndeclared, acknowledgedImports(projects));
  // Peer contexts repeat one package version as several instances; identical findings are reported once.
  const messages = [...new Set(report.undeclared.map(undeclaredImportMessage))];
  const optional = [...new Set(report.optionalUndeclared.map(optionalImportMessage))];
  const lines = policy === "strict" ? [...messages, ...optional] : messages;
  // Only findings this policy would have reported are summarised as acknowledged; optional ones stay silent under warn and error as before.
  const acknowledged = policy === "strict" ? [...report.acknowledged, ...report.acknowledgedOptional] : report.acknowledged;
  if (iteration === 1 && !announced.has(notice) && (lines.length || acknowledged.length || report.unused.length)) {
    announced.add(notice);
    for (const message of lines.slice(0, undeclaredImportLimit)) log(`${message}\n`);
    if (lines.length > undeclaredImportLimit) log(`BUNKO_UNDECLARED_IMPORT: ${lines.length - undeclaredImportLimit} additional warnings omitted\n`);
    if (acknowledged.length) log(`${acknowledgedImportSummary(acknowledged)}\n`);
    for (const entry of report.unused) log(`${unusedAcknowledgementMessage(entry)}\n`);
  }
  const failures = policy === "strict" ? lines.length : policy === "error" ? messages.length : 0;
  if (failures) throw new Error(`BUNKO_UNDECLARED_IMPORT: ${failures} undeclared runtime import(s) in the dependency closure; set deps.undeclaredImports to warn to continue`);
}

interface BuildContext {
  baseBlob: ReturnType<typeof sharedBlobs>;
  runtime: ReturnType<typeof runtimePreparation>;
  signing?: PreparedSigning;
  mappedAssets: Map<string, Awaited<ReturnType<typeof stageAssetMappings>>>;
  syntax: SyntaxCache;
  toolchainDigest: Digest;
  inputDigest: Digest;
  builder: Awaited<ReturnType<typeof builderIdentity>>;
  inputPaths?: Set<string>;
  cachePersistence: { disabled?: boolean };
  project: Project; runtimeCertificate?: Awaited<ReturnType<typeof runtimeCA>>; source: string; sourceDigest: Digest; plan: DependencyPlan;
  /** The frozen vendored capture; present exactly when the target uses depsSource vendored. */
  vendored?: VendoredCapture;
  toolchain: Toolchain; git: Record<string, string>; multiple: boolean; reports: Set<string>;
  closureProjects: Project[];
  closure: (projects: Project[], platform: Platform, iteration: number, notice: string) => Promise<Awaited<ReturnType<typeof dependencyClosure>>>;
  /** Undeclared-import findings are reported once per closure, whether they were projected or replayed from a plan. */
  closureNotices: Set<string>;
  sources: Map<string, Promise<{ source: LayoutSource | RegistrySource; pinned: { bytes: Uint8Array; descriptor: Descriptor; layout?: boolean }; trees: Map<Digest, Promise<BaseFilesystem>> }>>;
}
interface PreparedBuild {
  targetKey: string; result: BuildResult; store: BlobStore; descriptors: Descriptor[]; refName: string;
  finish(): Promise<BuildResult>; dispose(): Promise<void>;
}

async function prepareBuild(options: BuildOptions, context: BuildContext): Promise<PreparedBuild> {
  const timings: NonNullable<BuildResult["timings"]> = [];
  const emit = options.progress;
  options = { ...options, progress: (event) => {
    if (event.durationMs !== undefined && timings.length < 4096) timings.push({ phase: event.phase, platform: event.platform, status: event.status, durationMs: event.durationMs });
    emit?.(event);
  } };
  const stage = <T>(name: import("./progress.ts").ProgressEvent["phase"], task: () => Promise<T>, platform?: Platform) => phase(options.progress, name, task, context.project.name, platform ? `${platform.os}/${platform.architecture}` : undefined, context.project.directory);
  const log = options.log ? (message: string) => options.log!((options.jobs ?? 1) > 1 ? `[${context.project.name}] ${message}` : message) : () => {};
  const output = options.output ? await canonicalOutput(options.output) : undefined;
  const archive = options.tarball ? await canonicalOutput(options.tarball) : undefined;
  const report = options.report ? await canonicalOutput(options.report) : undefined;
  if (output) await assertOutputAvailable(output);
  if (archive) await assertFileAvailable(archive);
  if (report) await assertReportWritable(report);
  if (options.local && options.kind) throw new Error("--local and --kind are mutually exclusive");
  for (const path of [archive, report].filter((p): p is string => Boolean(p))) if (output && (path === output || path.startsWith(`${output}/`))) throw new Error("Tarball and report must be outside the OCI layout");
  if (archive && archive === report) throw new Error("Tarball and report must have different paths");
  if (options.base && options.baseLayout) throw new Error("--base and --base-layout are mutually exclusive");
  const timestamp = epoch();
  const project = context.project;
  const push = options.local || options.kind ? false : options.push ?? (!output && !archive);
  if (signingMode(options) && !push) throw new Error("Signing requires registry publication");
  const repo = options.repo ?? process.env.BUNKO_REPO;
  if (push && !repo) throw new Error("Registry push requires --repo or BUNKO_REPO");
  if (!push && !output && !archive && !options.local && !options.kind && !options.dryRun) throw new Error("--push=false requires --oci-layout, --tarball, --local, or --kind");
  const destination = repo ? repositoryName(repository(options.bare ? repo : `${repo}/${project.name}`)) : undefined;
  // Validate the prefix separately so a colon/tag cannot hide before /name.
  if (repo) repository(options.bare ? repo : `${repo}/bunko-validation`);
  const registry = options.registry ?? { credentials: registryCredentials() };
  const cacheDirectory = options.localCache === false ? undefined : await canonicalOutput(options.cacheDir ?? process.env.BUNKO_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "bunko", "v1"));
  // A vendored target installs nothing, so the install cache is never resolved for it.
  const installCache = project.depsSource === "vendored" ? undefined : await installCachePath(options);
  const toolchain = context.toolchain;
  const baseRef = project.base ?? (project.runtimeKind === "node" ? nodeBase(project.nodeVersion!, project.runtimeLibc) : `oven/bun:${toolchain.version}-${project.runtimeLibc === "musl" ? "alpine" : "distroless"}`);
  if (options.reproducible && !options.baseLayout && !/@sha256:[a-f0-9]{64}$/.test(baseRef)) throw new Error("--reproducible requires --base with a sha256 digest, or --base-layout");
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "bunko-")));
  try {
    const basePlatforms = new Map<Digest, Platform>();
    const store = new BlobStore(join(temporary, "store"), (descriptor, task) => !basePlatforms.has(descriptor.digest) ? task() : stage("base-pull", async () => {
      await task();
      metric("bunko.base.read.bytes", "By", descriptor.size, { "bunko.source": options.baseLayout ? "layout" : "registry" });
    }, basePlatforms.get(descriptor.digest)));
    const snapshotRoot = context.source;
    if (project.runtimeKind === "node") await checkNodeApplication(join(snapshotRoot, project.targetPath), Object.values(project.entrypoints ?? { default: project.entrypoint }), project.mode === "source");
    const sourceDigest = context.sourceDigest;
    const plan = context.plan;
    const git = context.git;
    const tags = [...new Set(options.tags ?? ["latest", ...(revisionTag(git) ? [revisionTag(git)!] : [])])];
    for (const tag of tags) if (!/^[\w][\w.-]{0,127}$/.test(tag)) throw new Error(`Invalid image tag: ${tag}`);
    const cacheReadRepo = options.registryCache === false ? undefined : options.cacheRepo ?? process.env.BUNKO_CACHE_REPO ?? (push ? destination : undefined);
    const cacheRepo = options.registryCache === false ? undefined : options.cacheRepo ?? process.env.BUNKO_CACHE_REPO;
    if (options.cacheExportError === "fail" && !cacheRepo && !options.cacheTo?.length) throw new Error("Strict cache export requires a cache write destination; use --cache-to or --cache-repo");
    const locations = async (direction: "from" | "to") => Promise.all(cacheLocations(direction === "from" ? options.cacheFrom : options.cacheTo, direction)
      .map(async (location) => location.type === "local" ? { ...location, path: await canonicalCachePath(location.path) } : location));
    const cache = new LayerCache(store, {
      persistence: context.cachePersistence, exportError: options.cacheExportError, directory: cacheDirectory,
      repository: options.cacheWrite === false ? undefined : cacheRepo,
      sources: await locations("from"), destinations: options.cacheWrite === false ? [] : await locations("to"),
      readRepositories: cacheReadRepo ? [cacheReadRepo] : [], registry, log,
    });
    log(`Resolving base ${options.baseLayout ?? baseRef}\n`);
    const sourceKey = options.baseLayout ? `layout:${resolve(options.baseLayout)}` : `registry:${baseRef}`;
    if (!context.sources.has(sourceKey)) context.sources.set(sourceKey, (async () => {
      const source = options.baseLayout ? new LayoutSource(resolve(options.baseLayout)) : new RegistrySource(baseRef, registry);
      return { source, pinned: await (source instanceof LayoutSource ? source.baseRoot() : source.root()), trees: new Map<Digest, Promise<BaseFilesystem>>() };
    })());
    const { source, pinned, trees } = await context.sources.get(sourceKey)!;
    const baseAnnotations = (digest: Digest): Record<string, string> => ({ "org.opencontainers.image.base.digest": digest,
      ...(source instanceof RegistrySource ? { "org.opencontainers.image.base.name": `${repositoryName(source.ref)}@${digest}` } : {}) });
    // The base is pinned to an immutable digest, so its inspected tree is a pure function of
    // (digest, inspection version): a validated local record replaces decoding every base layer,
    // and leaves the layer blobs deferred until assembly or publication actually needs them.
    const filesystem = (base: BaseImage) => {
      const digest = base.descriptor.digest;
      if (!trees.has(digest)) trees.set(digest, stage("base-inspect", async () => {
        const hit = cacheDirectory ? await readBaseInspection(cacheDirectory, digest, log) : undefined;
        cache.note({ kind: "base", key: digest, status: hit?.tree ? "local" : cacheDirectory ? "miss" : "bypass",
          ...(hit?.tree ? {} : { reason: !cacheDirectory ? "disabled" : hit!.invalid ? "invalid-or-unavailable" : "not-found" }) });
        if (hit?.tree) { log(`Reusing inspected base filesystem (${digest})\n`); return hit.tree; }
        const tree = await baseFilesystem(store, base, temporary);
        if (cacheDirectory) await writeBaseInspection(cacheDirectory, digest, tree, context.cachePersistence, log);
        return tree;
      }, project.platforms.find((platform) => platform.architecture === base.config.architecture)));
      return trees.get(digest)!;
    };
    const fixedSource = { root: async () => pinned, blob: (descriptor: Descriptor) => context.baseBlob(source, descriptor) };
    const bases: BaseImage[] = [];
    for (const platform of project.platforms) {
      const base = await stage("base-resolve", () => resolveBase(fixedSource, platform, store, true), platform);
      if (source instanceof RegistrySource) for (const layer of base.manifest.layers) store.origins.set(layer.digest, source.ref);
      bases.push(base);
      for (const layer of base.manifest.layers) if (!basePlatforms.has(layer.digest)) basePlatforms.set(layer.digest, platform);
    }
    for (const [index, base] of bases.entries()) {
      const tree = await filesystem(base);
      assertBaseWorkdir(tree, project.workdir);
      if (project.runtimeKind === "node") assertNodeExecutable(tree, project.bunPath);
      assertBaseLibc(tree, project.runtimeLibc, project.platforms[index]!);
    }
    const libraryPath = (base: BaseImage) => project.env.LD_LIBRARY_PATH ?? base.config.config?.Env?.findLast((value) => value.startsWith("LD_LIBRARY_PATH="))?.slice(16) ?? "";
    const compileRuntimes: Awaited<ReturnType<typeof downloadRuntime>>[] = [];
    if (project.mode === "compile") for (const platform of project.platforms) compileRuntimes.push(await stage("runtime", () => context.runtime(platform, project.runtimeLibc), platform));
    for (const [index, runtime] of compileRuntimes.entries()) assertRuntimeBase(runtime.metadata, await filesystem(bases[index]!), libraryPath(bases[index]!));
    const runtimes: { executable: { source: string; size: number }; tree: BaseFilesystem; metadata: InjectedRuntime }[] = [];
    if (project.runtimeInject) {
      for (const [index, platform] of project.platforms.entries()) {
        const runtime = await stage("runtime", () => context.runtime(platform, project.runtimeLibc), platform);
        runtime.metadata.path = project.bunPath;
        const tree = await filesystem(bases[index]!);
        runtimes.push({ ...runtime, tree });
      }
    }
    const baseInventories = await Promise.all(bases.map(async (base, i) => {
      const ref = options.baseSBOMs?.[`linux/${project.platforms[i]!.architecture}`];
      return ref ? await baseInventory(ref, [base.descriptor.digest], registry) : undefined;
    }));
    if (options.depsVerifyKey) for (const reference of new Set(Object.values(options.externalDepsByTarget?.[project.directory] ?? options.externalDeps ?? {}))) {
      await verifyImage(reference, options.depsVerifyKey, true, options.cosignPath, registry.insecure, registry.credentials);
    }
    const prefix = project.workdir.slice(1);
    const originalAssets = await assetEntries(join(snapshotRoot, project.targetPath), project.assets, prefix, project.assetExcludes.length > 0);
    const selectedAssets = assetPolicy(originalAssets, prefix, project.assetExcludes, project.assetMode);
    // Image asset sources resolve per target platform, so the asset layer is computed per platform and shared by key.
    const assetSets: { entries: typeof selectedAssets; materials: AssetMaterial[]; roots: string[]; key: Digest }[] = [];
    for (const target of project.platforms) {
      const staged = context.mappedAssets.get(platformKey(target))!;
      const entries = [...(project.mode === "source" ? [] : selectedAssets), ...staged.entries, ...context.runtimeCertificate ? [context.runtimeCertificate.entry] : []];
      assertNoLayerCollision([entries]);
      assetSets.push({ entries, materials: staged.materials, roots: [prefix, ...staged.materials.map((material) => material.to.slice(1))],
        key: cacheKey({ kind: "assets", policy: cachePolicies.assets, packFormat, epoch: timestamp, destination: project.workdir, ...(staged.materials.length ? { materials: staged.materials } : {}), entries: await assetInputs(entries) }) });
    }
    // One entry per distinct material, naming every target platform that resolved to it.
    const materialsByIdentity = new Map<string, AssetMaterial & { platforms: string[] }>();
    for (const [index, set] of assetSets.entries()) for (const material of set.materials) {
      const identity = Buffer.from(canonicalJSON(material)).toString(), target = project.platforms[index]!;
      if (!materialsByIdentity.has(identity)) materialsByIdentity.set(identity, { ...material, platforms: [] });
      materialsByIdentity.get(identity)!.platforms.push(`${target.os}/${target.architecture}`);
    }
    const assetMaterials = [...materialsByIdentity.values()];
    const validatedNodeLayers = new Set<Digest>();
    /** Packaged-layer trees keyed by layer digests; decoded only when a missing library may come from RUNPATH. */
    const packagedTrees = new Map<Digest, Promise<BaseFilesystem>>();
    const records: CacheRecord[] = [];
    const plans: ClosurePlanRecord[] = [];
    async function runBuild(iteration: number): Promise<PlatformResult[]> {
      const result: PlatformResult[] = [];
      let sharedBundle: Awaited<ReturnType<typeof bundle>> | undefined;
      const assetLayers = new Map<Digest, Layer | undefined>();
      for (const [index, platform] of project.platforms.entries()) {
        await stage("assemble", async () => {
        const { entries: assets, key: assetKey, roots: layerRoots } = assetSets[index]!;
        let assetsLayer: Layer | undefined;
        if (assets.length) {
          if (!assetLayers.has(assetKey)) {
            const hit = await cache.get(assetKey, "assets", options.verifyDeterministic, { destination: project.workdir, platform: null });
            const layer = hit?.layer ?? await stage("pack", () => packLayer(store, assets, "assets", timestamp, layerRoots));
            assetLayers.set(assetKey, layer);
            if (!hit && iteration === 1 && layer) records.push({ schemaVersion: 1, writer: cacheWriter, key: assetKey, kind: "assets", packFormat, destination: project.workdir, platform: null, layer, inventory: [], native: [] });
          }
          assetsLayer = assetLayers.get(assetKey);
        }
        const base = bases[index]!;
        const ca = context.runtimeCertificate;
        const caEnvironment = runtimeCAEnvironment(project, ca?.metadata, base.config.config?.Env);
        const tree = await filesystem(base);
        if (assets.length) assertBaseDataPaths(tree, assets);
        const inputRuntime = runtimes[index];
        const runtime = inputRuntime ? { ...await injectedLayer(store, inputRuntime.metadata, inputRuntime.executable, inputRuntime.tree, timestamp, libraryPath(base)), metadata: inputRuntime.metadata } : undefined;
        if (runtime) {
          const key = cacheKey({ kind: "runtime", policy: cachePolicies.runtime, packFormat, epoch: timestamp, platform, metadata: runtime.metadata });
          const hit = await cache.get(key, "runtime", options.verifyDeterministic, { destination: project.bunPath, platform });
          // Authenticated bytes, not registry-supplied metadata, determine the injected layer.
          if (hit && hit.layer.diffId !== runtime.layer.diffId) throw new Error("Runtime layer cache disagrees with authenticated release bytes");
          if (!hit && iteration === 1) records.push({ schemaVersion: 1, writer: cacheWriter, key, kind: "runtime", packFormat, destination: project.bunPath, platform, layer: runtime.layer, inventory: [], native: [] });
        }
        const root = join(temporary, `build-${iteration}-${platform.architecture}`);
        const noteOmittedAddons = (omitted: number) => { if (omitted) log(`Omitted ${omitted} native addon file/link(s) built for other platforms (${platform.architecture})\n`); };
        let depsLayer: Layer | undefined;
        let inventory: InventoryEntry[] = [], native: NativeBinary[] = [];
        let depsEntries: Awaited<ReturnType<typeof runtimeEntries>>["entries"] = [];
        let aliases: Awaited<ReturnType<typeof dependencyClosure>>["entries"] = [];
        let dependencyArtifactDigest: Digest | undefined;
        let vendoredReport: VendoredPlatformReport | undefined;
        const dependencyArtifact = (options.externalDepsByTarget?.[project.directory] ?? options.externalDeps)?.[`${platform.os}/${platform.architecture}`];
        // Imported artifacts have no closure accounting; projected empty closures do.
        let closureSizes: PlatformResult["closure"] = project.depsStrategy === "closure" && !dependencyArtifact ? { bytes: 0, files: 0, packages: [], duplicates: [] } : undefined;
        if (project.depsSource === "vendored") {
          // Every check runs on the current capture before the cache lookup; a hit only skips packing.
          const content = await vendoredDependencies(context.vendored!, snapshotRoot, prefix, platform, project.runtimeLibc, project.nativeRequired);
          depsEntries = content.entries; inventory = content.inventory; native = content.native; vendoredReport = content.report;
          noteOmittedAddons(content.report.omittedAddons.length);
          if (iteration === 1 && !project.nativeRequired?.length && content.report.omittedPackages.length) log(`BUNKO_VENDORED_NATIVE_UNCHECKED: omitted ${content.report.omittedPackages.length} platform-constrained package(s) for ${platform.os}/${platform.architecture}; declare bunko.nativeRequired to check native companion resolution\n`);
          const key = cacheKey({ kind: "deps", policy: vendoredPolicy, packFormat, epoch: timestamp, destination: project.workdir, platform, libc: project.runtimeLibc, entries: content.identity });
          const hit = await cache.get(key, "deps", options.verifyDeterministic, { destination: project.workdir, platform });
          depsLayer = hit?.layer ?? await stage("pack", () => packLayer(store, depsEntries, "deps", timestamp, [prefix]));
          if (!hit && iteration === 1 && depsLayer) records.push({ schemaVersion: 1, writer: cacheWriter, key, kind: "deps", packFormat, destination: project.workdir, platform, layer: depsLayer, inventory, native });
        } else if (dependencyArtifact) {
          const content = await importDependencies(dependencyArtifact, platform, project.workdir, plan.lock, join(temporary, `external-${iteration}-${platform.architecture}`), registry, project.targetPath);
          dependencyArtifactDigest = content.artifactDigest;
          noteOmittedAddons(content.omitted.length);
          depsEntries = content.entries; inventory = content.inventory; native = content.native;
          for (const name of project.external) if (!(project.mode === "source" && Object.hasOwn(JSON.parse(project.manifestText).optionalDependencies ?? {}, name)) && !inventory.some((item) => item.name === name)) throw new Error(`External artifact is missing runtime package: ${name}`);
          depsLayer = await stage("pack", () => packLayer(store, depsEntries, "deps", timestamp, [prefix]));
        } else if (project.depsStrategy === "closure" && context.closureProjects.some((p) => p.external.length)) {
          const destination = `${project.workdir}/node_modules`;
          // The plan key is computed from inputs that exist before any install, so an
          // unchanged closure skips both the frozen Linux install and per-file projection.
          const planKey = cacheKey({ kind: "deps-plan", policy: cachePolicies.deps, layout: closurePlanLayout, packFormat, epoch: timestamp, destination, ...closurePlanInputs(plan, toolchain, platform, base.descriptor.digest, context.closureProjects) });
          const notice = `${planKey}/${platform.architecture}`;
          // The plan key omits the selected targets' own sources, so a recorded closure that
          // packages one of them (a cycle, a self-external, one shared target externalising
          // another, or a plan written before the key dropped them) is not reusable. That, and the
          // layer the plan names, decide acceptance inside the lookup, so a source holding an
          // unusable plan does not hide a usable one behind it.
          let reused: CacheRecord | undefined;
          // Sources often hold plans naming the same closure layer, so each layer key is resolved
          // once: a second candidate reuses the outcome instead of repeating the lookup and its event.
          const attemptedDeps = new Map<Digest, CacheRecord | undefined>();
          const { record: planned, origin: planOrigin } = await cache.plan(planKey, { destination, platform }, {
            bypass: options.verifyDeterministic,
            accept: async (candidate) => {
              if (closureCoversTarget(candidate.packages, context.closureProjects)) return false;
              if (!attemptedDeps.has(candidate.key)) attemptedDeps.set(candidate.key, await cache.get(candidate.key, "deps", false, { destination, platform }));
              reused = attemptedDeps.get(candidate.key);
              return Boolean(reused);
            },
          });
          if (planned && reused) {
            aliases = planned.aliases[project.targetPath] ?? [];
            inventory = reused.inventory; native = reused.native; depsLayer = reused.layer;
            closureSizes = { bytes: planned.packages.reduce((total, pkg) => total + pkg.bytes, 0), files: planned.packages.reduce((total, pkg) => total + pkg.files, 0), packages: planned.packages, duplicates: closureDuplicates(planned.packages) };
            noteOmittedAddons(planned.omitted);
            reportUndeclaredImports(planned.undeclared, planned.optionalUndeclared, context.closureProjects, notice, context.closureNotices, iteration, log);
            log(`Reusing dependency closure (${platform.architecture})${planOrigin === "registry" ? " from registry plan" : ""}\n`);
          } else {
            const content = await context.closure(context.closureProjects, platform, iteration, notice);
            aliases = content.aliases.get(project.targetPath) ?? [];
            inventory = content.inventory; native = content.native;
            closureSizes = { bytes: content.packages.reduce((total, pkg) => total + pkg.bytes, 0), files: content.packages.reduce((total, pkg) => total + pkg.files, 0), packages: content.packages, duplicates: content.duplicates };
            noteOmittedAddons(content.omitted.length);
            const key = cacheKey({ kind: "deps", policy: cachePolicies.deps, packFormat, epoch: timestamp, destination,
              strategy: closureStrategy, entries: await assetInputs(content.entries), platform, base: base.descriptor.digest,
              toolchain: { version: toolchain.version, revision: toolchain.revision }, libc: project.runtimeLibc, scripts: false, ...(project.runtimeKind === "node" ? { runtimeKind: "node", runtimePath: project.bunPath, nodeVersion: project.nodeVersion } : {}) });
            // A plan candidate that already resolved this exact key needs no second lookup or event.
            const hit = attemptedDeps.has(key) ? attemptedDeps.get(key) : await cache.get(key, "deps", options.verifyDeterministic, { destination, platform });
            depsEntries = content.entries;
            depsLayer = hit?.layer ?? await stage("pack", () => packLayer(store, depsEntries, "deps", timestamp, [prefix]));
            if (!hit && iteration === 1 && depsLayer) records.push({ schemaVersion: 1, writer: cacheWriter, key, kind: "deps", packFormat, destination, platform, layer: depsLayer, inventory, native });
            if (iteration === 1 && depsLayer && !closureCoversTarget(content.packages, context.closureProjects)) plans.push({ schemaVersion: 1, writer: cacheWriter, kind: "deps-plan", layout: closurePlanLayout, packFormat, planKey, key, destination, platform, aliases: Object.fromEntries(content.aliases), undeclared: content.undeclared, optionalUndeclared: content.optionalUndeclared, packages: content.packages, omitted: content.omitted.length });
          }
        } else if (project.external.length || project.mode === "source" && plan.lock) {
          const key = cacheKey({ kind: "deps", policy: cachePolicies.deps, packFormat, epoch: timestamp, destination: `${project.workdir}/node_modules`, ...dependencyInputs(plan, toolchain, platform, base.descriptor.digest, project) });
          const hit = await cache.get(key, "deps", options.verifyDeterministic, { destination: `${project.workdir}/node_modules`, platform });
          if (hit) { depsLayer = hit.layer; inventory = hit.inventory; native = hit.native; }
          else {
            log(`Installing Linux production dependencies (${platform.architecture})\n`);
            const runtime = join(temporary, `runtime-${iteration}-${platform.architecture}`);
            await copyTree(snapshotRoot, runtime);
            await phase(options.progress, "install", () => installDependencies(runtime, plan, toolchain, platform, installCache, options.offline), undefined, `${platform.os}/${platform.architecture}`);
            const content = project.workspace ? await workspaceRuntime(runtime, prefix, platform, plan, project) : await runtimeEntries(runtime, prefix, platform, false, project.allowIgnoredScripts);
            depsEntries = content.entries; inventory = content.inventory; native = content.native;
            noteOmittedAddons(content.omitted.length);
            depsLayer = await stage("pack", () => packLayer(store, depsEntries, "deps", timestamp, [prefix]));
            if (iteration === 1 && depsLayer) records.push({ schemaVersion: 1, writer: cacheWriter, key, kind: "deps", packFormat, destination: `${project.workdir}/node_modules`, platform, layer: depsLayer, inventory, native });
          }
        }
        if (native.length && !project.base && !options.baseLayout) throw new Error("Native dependencies require an explicit --base or bunko.base containing their shared libraries; the default distroless base may not provide libgcc/libstdc++ (use a suitable Bun slim/custom base)");
        // A vendored application layer is keyed by first-party inputs only, never by the dependency layer.
        const appKey = project.depsSource === "vendored" ? cacheKey({ kind: "app", format: vendoredApplicationFormat, builder: context.builder.digest, packFormat, epoch: timestamp, sourceDigest: context.vendored!.applicationDigest(), toolchainExecutable: context.toolchainDigest,
          entrypoint: project.entrypoint, entrypoints: project.entrypoints, defaultEntrypoint: project.defaultEntrypoint, mode: project.mode, destination: project.workdir, platform, libc: project.runtimeLibc,
          assets: { patterns: project.assets, excludes: project.assetExcludes, mode: project.assetMode }, ...(project.runtimeKind === "node" ? { runtimeKind: "node", runtimePath: project.bunPath, nodeVersion: project.nodeVersion } : {}) }) : cacheKey({ kind: "app", format: "application-v3", builder: context.builder.digest, packFormat, epoch: timestamp,
          compileRuntime: compileRuntimes[index]?.metadata, compileRuntimeArgs: project.mode === "compile" ? project.runtimeArgs : undefined, sourceDigest: context.inputDigest, toolchainExecutable: context.toolchainDigest, host: { os: process.platform, arch: process.arch }, targetPath: project.targetPath, entrypoint: project.entrypoint, entrypoints: project.entrypoints, defaultEntrypoint: project.defaultEntrypoint, mode: project.mode, build: project.build,
          destination: project.workdir, dependencies: depsLayer?.descriptor.digest, dependencyArtifact: dependencyArtifactDigest,
          aliases: await assetInputs(aliases), ...dependencyInputs(plan, toolchain, platform, base.descriptor.digest, project) });
        const namedOutputs = project.entrypoints ? Object.fromEntries(Object.entries(project.entrypoints).map(([name, path]) => [name, project.mode === "source" ? join(project.targetPath, path) : path.replace(/\.[^.]+$/, project.runtimeKind === "node" ? ".mjs" : ".js")])) : undefined;
        const appHit = await cache.get(appKey, "app", options.appCache === false || options.verifyDeterministic, { destination: project.workdir, platform, ...(namedOutputs ? { application: { entry: namedOutputs[project.defaultEntrypoint!]!, entrypoints: namedOutputs } } : {}) });
        let application: { locations?: LocationDiagnostics; aotWarnings?: AotDiagnostics; entry: string; entrypoints?: Record<string, string>; inventory: InventoryEntry[] };
        let app: Awaited<ReturnType<typeof fileEntries>>;
        let applicationMetadata: CacheRecord["application"];
        let cacheable = true;
        if (appHit) {
          applicationMetadata = appHit.application!;
          application = { locations: applicationMetadata.locations, aotWarnings: applicationMetadata.aotWarnings, entry: applicationMetadata.entry, entrypoints: applicationMetadata.entrypoints, inventory: appHit.inventory };
          app = applicationMetadata.entries.map((entry) => entry.type === "file" ? { ...entry, type: "file" as const, content: Buffer.alloc(0) } : { ...entry, type: "directory" as const });
          log(`Reusing application output (${platform.architecture})\n`);
        } else {
          // Cached output and a reusable bundle already own their input files.
          // Materialize a writable workspace only for an actual source/bundle job.
          if (project.depsSource !== "vendored" && (project.mode === "source" || !sharedBundle)) await copyTree(snapshotRoot, root);
          const installBuildDeps = (filters?: string[]) => phase(options.progress, "build-deps", () => installDependencies(root, plan, toolchain, undefined, installCache, options.offline, filters), undefined, `${platform.os}/${platform.architecture}`);
          const runBundle = () => stage("bundle", () => bundle({ ...project, platform }, toolchain, join(root, project.targetPath), log, root, context.syntax, compileRuntimes[index]));
          const scoped = !sharedBundle && project.mode !== "source" ? buildDependencyFilters(plan, project.targetPath) : undefined;
          if (!sharedBundle && project.mode !== "source") {
            log(`Preparing build dependencies (${platform.architecture})${scoped ? ` for ${project.targetPath}` : ""}\n`);
            await installBuildDeps(scoped);
          }
          log(`${project.mode === "source" ? "Packaging source for" : "Bundling"} ${project.entrypoint} for ${platform.os}/${platform.architecture}${iteration > 1 ? " (determinism verification)" : ""}\n`);
          let built = project.mode === "source" ? await sourceApplication(project, project.depsSource === "vendored" ? snapshotRoot : root) : sharedBundle;
          if (!built) {
            let retry: string | undefined;
            try {
              built = await runBundle();
              if (scoped && bundleOutsideBuildScope(plan, project.targetPath, built.inputs)) retry = "bundle reaches workspace source outside the filtered install";
            } catch (error) {
              if (!scoped || !unresolvedBundleImport(error)) throw error;
              retry = (error as Error).message;
            }
            if (retry) {
              log(`Build dependencies: falling back to a full workspace install (${retry})\n`);
              await rm(join(root, project.targetPath, OUTPUT_DIRECTORY, "out"), { recursive: true, force: true });
              await installBuildDeps();
              built = await runBundle();
            }
          }
          if (!built) throw new Error("Missing application bundle");
          if (project.mode === "bundle") sharedBundle = built;
          cacheable = !context.inputPaths || built.inputs.every((path) => context.inputPaths!.has(path));
          if (!cacheable) log("Application input tracking could not account for all bundled inputs; skipping cache write\n");
          application = built;
          app = project.depsSource === "vendored" ? context.vendored!.applicationEntries(snapshotRoot, prefix) : await fileEntries(built.outdir, prefix);
          if (project.mode === "source") {
            const sourcePath = (path: string) => join(prefix, project.targetPath, path.slice(prefix.length + 1));
            const original = new Set(originalAssets.map((entry) => sourcePath(entry.path)));
            const selected = new Map(selectedAssets.map((entry) => [sourcePath(entry.path), entry]));
            app = app.filter((entry) => !original.has(entry.path) || selected.has(entry.path)).map((entry) => {
              const asset = selected.get(entry.path);
              return entry.type === "file" && asset?.type === "file" ? { ...entry, mode: asset.mode, executable: asset.executable } : entry;
            });
            for (const entry of Object.values(built.entrypoints ?? { default: built.entry })) if (!app.some((file) => file.type === "file" && file.path === `${prefix}/${entry}`)) throw new Error("Asset exclusion removed an application entrypoint");
          }
          applicationMetadata = { locations: built.locations, ...("aotWarnings" in built && built.aotWarnings ? { aotWarnings: built.aotWarnings } : {}), entry: built.entry, entrypoints: built.entrypoints, entries: app.map((entry) => ({ path: entry.path, type: entry.type as "file" | "directory" })) };
        }
        if (iteration === 1 && index === 0 && application.locations) {
          if (application.locations.total) log(`${locationMessage}\n`);
          for (const warning of application.locations.warnings) log(`${warning.code} ${warning.file}:${warning.line}:${warning.column} (${warning.expression})\n`);
          if (application.locations.total > application.locations.warnings.length) log(`BUNKO_MODULE_LOCATION: ${application.locations.total - application.locations.warnings.length} additional warnings omitted\n`);
          const hint = locationHint(application.locations.packages);
          if (hint) log(`${hint}\n`);
          const resolves = application.locations.resolves;
          if (resolves) {
            log(`${resolveMessage}${project.mode === "compile" ? "" : " In bundle mode the package can instead stay in node_modules through bunko.external."}\n`);
            for (const warning of resolves.warnings) log(`${warning.code} ${warning.file}:${warning.line}:${warning.column} (${JSON.stringify(warning.specifier)})\n`);
            if (resolves.total > resolves.warnings.length) log(`BUNKO_PACKAGE_RESOLVE: ${resolves.total - resolves.warnings.length} additional warnings omitted\n`);
          }
          if (application.locations.total && project.moduleLocations === "error") throw new Error(`Module-location diagnostics fail this build (build.moduleLocations=error): ${application.locations.total} flagged reference${application.locations.total === 1 ? "" : "s"}`);
        }
        if (iteration === 1 && index === 0 && application.locations?.resolves && project.packageResolves === "error") throw new Error(`Package-resolve diagnostics fail this build (build.packageResolves=error): ${application.locations.resolves.total} flagged call${application.locations.resolves.total === 1 ? "" : "s"}`);
        if (iteration === 1 && application.aotWarnings?.total) {
          // Replayed on a cache hit as well: these warnings describe code that can throw at run time.
          for (const warning of application.aotWarnings.warnings) log(`${warning.code}${warning.file ? ` ${warning.file}:${warning.line}:${warning.column}` : ""} ${warning.message}\n`);
          if (application.aotWarnings.total > application.aotWarnings.warnings.length) log(`${application.aotWarnings.total - application.aotWarnings.warnings.length} additional AOT compiler warnings omitted\n`);
          log(`AOT compiler warnings (${platform.architecture}): ${aotSummary(application.aotWarnings)}\n`);
          const failing = aotFailures(application.aotWarnings, project.aotWarnings);
          if (failing.length) throw new Error(`AOT compiler warnings fail this build (build.aotWarnings): ${failing.join(", ")}`);
        }
        // Reserve runtime namespaces even when the corresponding trees are lazy. The comparison is
        // case-insensitive because assertNoLayerCollision rejects case-colliding paths, and a
        // dependency cache or closure plan hit contributes no entries for it to compare against.
        const reserved = [`${prefix}/node_modules`, `${prefix}/${workspaceDirectory}`, `${prefix}/${closureDirectory}`].map((path) => path.toLowerCase());
        if (depsLayer && [...assets, ...app].map((e) => e.path.toLowerCase()).some((path) => reserved.some((root) => path === root || path.startsWith(`${root}/`)))) throw new Error("Assets/application overlap runtime node_modules");
        app.push(...aliases);
        assertNoLayerCollision([runtime?.entries ?? [], depsEntries, assets, app]);
        const appLayer = appHit?.layer ?? await stage("pack", () => packLayer(store, app, "app", timestamp, [prefix]));
        if (!appHit && cacheable && options.appCache !== false && iteration === 1 && appLayer) records.push({ schemaVersion: 1, writer: cacheWriter, key: appKey, kind: "app", packFormat, destination: project.workdir, platform, layer: appLayer, inventory: application.inventory, native: [], application: applicationMetadata });
        const layers = [runtime?.layer, depsLayer, assetsLayer, appLayer].filter((l): l is Layer => Boolean(l));
        if (project.runtimeKind === "node") {
          const entries = Object.values(application.entrypoints ?? { default: application.entry }).map((entry) => `${prefix}/${entry}`);
          const graphKey = sha256(canonicalJSON([layers.map((layer) => layer.descriptor.digest), entries]));
          if (!validatedNodeLayers.has(graphKey)) { await checkNodeLayers(store, base, layers, entries, temporary); validatedNodeLayers.add(graphKey); }
        }
        const baseUser = base.config.config?.User;
        if (iteration === 1 && project.user === undefined && baseUser && isRootUser(baseUser)) log(`Base image declares User ${baseUser}; running as ${nonrootUser} (${platform.architecture}; set bunko.user to override)\n`);
        let capabilities = baseCapabilities(tree, base.config.config ?? {}, project.workdir, native);
        // Native packages often ship companion libraries located through DT_RUNPATH/$ORIGIN. Resolve those against the
        // actual packaged layers (including cache hits), in memory and without following links onto the host.
        const packagedLayers = [depsLayer, assetsLayer, appLayer].filter((l): l is Layer => Boolean(l));
        const searching = new Set(native.filter((binary) => binary.runpath?.length).map((binary) => binary.path));
        if (packagedLayers.length && searching.size && capabilities.missingFromBase.some((item) => searching.has(item.requiredBy))) {
          const packagedKey = sha256(canonicalJSON(packagedLayers.map((layer) => layer.descriptor.digest)));
          if (!packagedTrees.has(packagedKey)) packagedTrees.set(packagedKey, applyLayers(store, { ...base, manifest: { ...base.manifest, layers: packagedLayers.map((layer) => layer.descriptor) }, config: { ...base.config, rootfs: { type: "layers", diff_ids: packagedLayers.map((layer) => layer.diffId) } } }, temporary));
          // The advisory never fails a build: a tree beyond inspection limits keeps the base-only result.
          const packaged = await packagedTrees.get(packagedKey)!.catch(() => { throwIfCancelled(); return undefined; });
          if (packaged) capabilities = baseCapabilities(tree, base.config.config ?? {}, project.workdir, native, packaged);
        }
        assertNativeLibc(project.runtimeLibc, native, new Set(capabilities.inactiveNativeVariants.map((item) => item.path)));
        const image = await assembleImage(store, base, layers, {
          runtimeKind: project.runtimeKind, rebase: { runtimeKind: project.runtimeKind, mode: project.mode, libc: project.runtimeLibc, bunVersion: toolchain.version, bunRevision: toolchain.revision, runtimeOrigin: project.mode === "compile" ? "compiled" : runtime ? "injected" : "base" },
          platform, epoch: timestamp, entrypoint: project.mode === "compile" ? [`${project.workdir}/${application.entry}`] : project.entrypoints ? [project.bunPath, ...project.runtimeArgs, ...(project.runtimeKind !== "node" ? ["--no-install"] : [])] : [project.bunPath, ...project.runtimeArgs, ...(project.runtimeKind !== "node" ? ["--no-install"] : []), `${project.workdir}/${application.entry}`],
          inheritBaseOciLabels: project.inheritBaseOciLabels, annotations: { ...project.annotations, ...baseAnnotations(base.descriptor.digest) }, args: project.entrypoints ? [`${project.workdir}/${application.entry}`, ...project.args] : project.args, workdir: project.mode === "source" ? join(project.workdir, project.targetPath) : project.workdir, user: project.user, env: { ...project.env, ...caEnvironment }, ports: project.ports,
          labels: { ...project.labels, ...git, ...(project.runtimeKind === "node" ? { "org.bunko.runtime.kind": "node", "org.bunko.node.version": project.nodeVersion! } : {}), "org.bunko.version": VERSION, "org.bunko.builder.digest": context.builder.digest, "org.bunko.mode": project.mode, "org.bunko.runtime.libc": project.runtimeLibc,
            "org.bunko.base.digest": base.descriptor.digest, ...(base.indexDigest ? { "org.bunko.base.index.digest": base.indexDigest } : {}),
            "org.bunko.source.digest": sourceDigest, "org.bunko.bun.version": toolchain.version, "org.bunko.bun.revision": toolchain.revision, "org.bunko.pack.format": packFormat,
            ...(project.depsSource === "vendored" ? { [vendoredOriginLabel]: "vendored" } : {}) },
        }, true);
        if (iteration === 1) for (const missing of capabilities.missingFromBase) log(`BUNKO_MISSING_BASE_LIBRARY: base lacks ${missing.name}, required by ${missing.requiredBy}; application libraries outside its RUNPATH/RPATH and runtime loader compatibility remain unchecked\n`);
        const baseMetadata = baseInventories[index];
        const compileRuntime = compileRuntimes[index] ? (({ path, ...metadata }) => metadata)(compileRuntimes[index]!.metadata) : undefined;
        result.push({ ...(project.runtimeKind === "node" ? { nodeRuntime: { version: project.nodeVersion!, path: project.bunPath, verified: false as const } } : {}), baseCapabilities: capabilities, runtimeCA: ca?.metadata, compileRuntime, runtime: runtime?.metadata, locations: application.locations, ...(application.aotWarnings ? { aotWarnings: application.aotWarnings } : {}), entrypoints: application.entrypoints ? Object.fromEntries(Object.entries(application.entrypoints).map(([name, path]) => [name, `${project.workdir}/${path}`])) : undefined, baseInventory: baseMetadata ? { described: baseMetadata.described, namespace: baseMetadata.document.documentNamespace as string, digest: baseMetadata.payload.digest, artifactDigest: baseMetadata.manifest.digest, reference: baseMetadata.reference! } : undefined, platform, manifest: image.manifest, config: image.config, layers, baseDigest: base.descriptor.digest, inventory, native, bundledInventory: application.inventory, closure: closureSizes, dependencyArtifact: dependencyArtifactDigest, ...(vendoredReport ? { vendored: vendoredReport } : {}) });
        }, platform);
      }
      return result;
    }
    const images = await runBuild(1);
    if (options.verifyDeterministic) {
      const second = await runBuild(2);
      if (Buffer.compare(Buffer.from(canonicalJSON(images)), Buffer.from(canonicalJSON(second)))) throw new Error("Determinism verification failed: layers or image descriptors differ between isolated builds");
      log("Determinism verified: layers, config and platform manifests match\n");
    }
    for (const record of records) await cache.remember(record);
    await cache.persistHits();
    // Index the closure only after its layer is durable; rememberPlan reconfirms the record under its own lock.
    await cache.persistPlanHits();
    for (const entry of plans) await cache.rememberPlan(entry);
    const first = images[0]!;
    const root = options.noIndex ? first.manifest : await store.put(canonicalJSON({ schemaVersion: 2, mediaType: media.index, annotations: { ...project.annotations, ...baseAnnotations(pinned.descriptor.digest) }, manifests: images.map((image) => ({ ...image.manifest, platform: image.platform })) }), media.index);
    const localReference = options.local || options.kind ? localImageReference(project.name, root.digest, options.kind) : undefined;
    const result: BuildResult = {
      ...(context.signing ? { signing: context.signing.metadata } : {}),
      imageRepository: destination ?? `bunko.local/${project.name}`, buildParameters: buildParameters(project),
      schemaVersion: 2, timings, defaultEntrypoint: project.defaultEntrypoint, mode: project.mode,
      ...(project.depsSource === "vendored" ? { depsSource: "vendored" as const, vendored: { danglingLinks: context.vendored!.dangling } } : {}), target: project.name, targetPath: project.targetPath || ".", layout: options.dryRun ? undefined : output, tarball: options.dryRun ? undefined : archive,
      platform: project.platforms.map((p) => `${p.os}/${p.architecture}`).join(","), root, manifest: first.manifest, config: first.config,
      sourceDigest, runtimeCA: context.runtimeCertificate?.metadata, ...(assetMaterials.length ? { assetMaterials } : {}), baseDigest: first.baseDigest, baseRuntimeVerified: false, toolchain: { version: toolchain.version, revision: toolchain.revision, digest: context.toolchainDigest }, builder: context.builder,
      layers: first.layers, images, cache: cache.events, cacheExports: cache.exports, verifiedDeterministic: Boolean(options.verifyDeterministic), dryRun: Boolean(options.dryRun),
    };
    const attestations: Artifact[] = [];
    if (options.sbom) for (const image of images) attestations.push(await artifact(store, image.manifest, sbomType, spdx(project.name, image, timestamp, { version: toolchain.version, revision: toolchain.revision, embedded: project.mode === "compile" }, options.sbomEvidence ? buildEvidence(image, plan.lock) : undefined)));
    if (options.provenance) attestations.push(await artifact(store, root, provenanceType, provenance(result, plan.lock ? sha256(canonicalJSON(plan.lock)) : undefined)));
    if (attestations.length || context.signing) result.supplyChain = { status: "prepared" };
    if (attestations.length) result.attestations = attestations.map(({ subject, manifest }) => ({ subject, manifest }));
    const descriptors = [...attestations.flatMap((item) => [item.manifest, ...item.blobs]), ...bases.flatMap((base) => base.manifest.layers), ...images.flatMap((image) => [...image.layers.map((l) => l.descriptor), image.config, image.manifest])];
    const refName = `${destination ?? `bunko.local/${project.name}`}:${tags[0] ?? "latest"}`;
    return { targetKey: project.directory, result, store, descriptors, refName,
      dispose: () => rm(temporary, { recursive: true, force: true }),
      finish: async () => {
        if (!options.dryRun) {
          if (output && !context.multiple) await exportLayout(store, output, root, descriptors, refName);
          if (archive || localReference) {
            const archivePath = archive ?? join(temporary, "image.tar");
            await exportDockerArchive(store, first.manifest, archivePath, localReference ?? `${destination ?? `bunko.local/${project.name}`}:sha256-${root.digest.slice(7)}`, timestamp);
            if (localReference) { await loadArchive(archivePath, localReference, options.kind); result.localReference = localReference; }
          }
        }
        if (push && destination) {
          log(`${options.dryRun ? "Estimating transfer to" : "Publishing to"} ${destination}\n`);
          try {
            const publisher = new Publisher(destination, registry);
            result.publication = await stage("push", () => publisher.publish(store, root, tags, new Map(images.flatMap((image) => image.layers.map((l) => [l.descriptor.digest, l.kind] as const))), options.dryRun, options.tagConflict));
            for (const skipped of result.publication.skippedTags ?? []) log(`Registry kept immutable tag ${skipped.tag} at ${skipped.digest}\n`);
            if (options.dryRun) {
              for (const item of attestations) {
                accumulate(result.publication, await publisher.publish(store, item.manifest, [], new Map(item.blobs.map((d) => [d.digest, "attestation"])), true));
              }
            } else {
              if (result.supplyChain) result.supplyChain.status = "attaching";
              await publishArtifacts(publisher, store, attestations, (publication, elapsedMs) => accumulate(result.publication!, publication, elapsedMs));
              if (context.signing && result.supplyChain) result.supplyChain.status = "signing";
              if (context.signing) await signConfiguredImages([root, ...images.map((image) => image.manifest), ...attestations.map((item) => item.manifest)].map((d) => `${destination}@${d.digest}`), context.signing, options.cosignPath, options.registry?.insecure, options.registry?.credentials);
              if (result.supplyChain) result.supplyChain.status = "complete";
            }
          }
          catch (error) {
            if (error instanceof PublicationError && !result.publication) result.publication = error.result;
            if (report && !context.multiple) await writeFailureReport(report, { ...result, status: "failed", error: error instanceof Error ? error.message : "Publication failed" }, error, context.reports);
            throw error;
          }
          finally {
            for (const transfer of result.publication?.transfers ?? []) metric("bunko.image.transfer.bytes", "By", transfer.action === "uploaded" ? transfer.uploaded : transfer.size, { "bunko.transfer.action": transfer.action });
          }
        }
        if (!push && !options.dryRun && result.supplyChain) result.supplyChain.status = "complete";
        if (!options.dryRun && !options.offline) await cache.publish();
        if (report && !context.multiple && !options.imageRefs) await writeReport(report, result, context.reports);
        if (output && !options.dryRun) log(`OCI layout: ${output}\n`);
        log(`Image: ${root.digest}\n`);
        for (const [index, image] of images.entries()) log(imageSizeSummary(image.platform, [...bases[index]!.manifest.layers.map((descriptor) => ({ kind: "base", descriptor })), ...image.layers]));
        if (archive || localReference) log("Docker archive/loading expands layers; local size reports are not comparable to stored layer bytes.\n");
        if (result.publication) log(`Layer/config bytes ${options.dryRun ? "estimated" : "uploaded"}: ${result.publication.transfers.reduce((sum, t) => sum + t.uploaded, 0)} (${result.publication.blobs.reused} reused, ${result.publication.blobs.mounted} mounted, ${options.dryRun ? result.publication.blobs.wouldUpload : result.publication.blobs.uploaded} ${options.dryRun ? "pending" : "uploaded"}, ${result.publication.elapsedMs} ms)\n`);
        return result;
      },
    };
  } catch (error) { await cleanupAfterTasks(() => rm(temporary, { recursive: true, force: true })); throw error; }
}

/** Single-target API retained for callers that expect one BuildResult. */
export async function build(options: BuildOptions): Promise<BuildResult> {
  return (await buildTargets(options, true))[0]!;
}

export interface PreparedTargets {
  results: BuildResult[];
  finish(): Promise<BuildResult[]>;
  dispose(): Promise<void>;
}

export async function buildTargets(options: BuildOptions, single = false): Promise<BuildResult[]> {
  const prepared = await prepareTargets(options, single);
  try { return await prepared.finish(); }
  finally { await prepared.dispose(); }
}

/** Prepare independently from publication so resolve can validate/build every
 * source context before any image is published. Always dispose the returned batch. */
export async function prepareTargets(options: BuildOptions, single = false, sources: BuildContext["sources"] = new Map()): Promise<PreparedTargets> {
  const credentials = options.registry?.credentials ?? registryCredentials();
  options = { ...options, registry: { ...options.registry, credentials, sensitivePaths: [...options.registry?.sensitivePaths ?? [], ...credentials.sensitivePaths ?? []] } };
  options = offlineOptions(options);
  options = { ...supplyChainOptions(options), assetContexts: normalizeAssetContexts(options.assetContexts) };
  validateCacheOptions(options);
  const explicitCachePaths = await Promise.all([...cacheLocations(options.cacheFrom, "from"), ...cacheLocations(options.cacheTo, "to")].flatMap((location) => location.type === "local" ? [canonicalCachePath(location.path)] : []));
  const imageRefs = await referenceOutput(options.imageRefs, [options.report, options.output, options.tarball, options.cacheDir, options.installCache, options.runtimeCache, ...explicitCachePaths]);
  if (imageRefs && (options.dryRun || options.local || options.kind || !(options.push ?? (!options.output && !options.tarball)))) throw new Error("--image-refs requires Registry publication");
  validateGitMetadataOptions(options);
  const jobs = options.jobs ?? 1;
  if (!Number.isSafeInteger(jobs) || jobs < 1 || jobs > 32) throw new Error("--jobs must be an integer from 1 to 32");
  if ((options.sbom || options.provenance) && (options.local || options.kind || options.tarball) && !options.output) throw new Error("SBOM/provenance output requires an OCI layout or registry-only publication");
  if (signingMode(options) && options.registry?.tls && Object.keys(options.registry.tls).length) throw new Error("Integrated signing cannot use Registry TLS configuration; publish first and sign with a separately configured cosign client");
  if (signingMode(options) && (options.push === false || options.local || options.kind || options.tarball || options.dryRun)) throw new Error("Signing requires registry publication and cannot be used with dry-run");
  if (options.cosignPath && !signingMode(options) && !options.depsVerifyKey) throw new Error("cosignPath requires signing or dependency verification");
  if (signingMode(options) || options.depsVerifyKey) await assertCosign(options.cosignPath, signingMode(options) === "keyless");
  const signing = await prepareSigning(options);
  const signingPaths = await Promise.all((signing?.paths ?? []).map(canonicalOutput));
  const configuration = await configurationPlan(options, single);
  const { discovered, projects, sharedDeps, multiple } = configuration;
  options = configuration.options;
  for (const project of projects) if (project.inheritedDefaults.length) options.log?.(`Inherited workspace default keys for ${project.name}: ${JSON.stringify(project.inheritedDefaults)}\n`);
  const output = options.output ? await canonicalOutput(options.output) : undefined;
  const report = options.report ? await canonicalOutput(options.report) : undefined;
  const archive = options.tarball ? await canonicalOutput(options.tarball) : undefined;
  if (output) await assertOutputAvailable(output);
  if (report) await assertReportWritable(report);
  if (archive) await assertFileAvailable(archive);
  for (const path of [archive, report].filter((p): p is string => Boolean(p))) if (output && (path === output || path.startsWith(`${output}/`))) throw new Error("Tarball and report must be outside the OCI layout");
  if (archive && archive === report) throw new Error("Tarball and report must have different paths");
  const cacheDirectory = options.localCache === false ? undefined : await canonicalOutput(options.cacheDir ?? process.env.BUNKO_CACHE_DIR ?? join(process.env.XDG_CACHE_HOME ?? join(homedir(), ".cache"), "bunko", "v1"));
  // Vendored dependencies install nothing: the install cache, npm certificate configuration and
  // install network trust inputs are neither resolved nor excluded, so they cannot affect or fail the build.
  const vendored = projects.some((project) => project.depsSource === "vendored") ? new VendoredCapture() : undefined;
  const installCache = vendored ? undefined : await installCachePath(options);
  const assetCache = options.localCache === false ? undefined : await assetCachePath(options.assetCache);
  const signingFile = options.signKey && !/^[a-z][a-z0-9+.-]*:\/\//i.test(options.signKey) ? await canonicalOutput(options.signKey) : undefined;
  const runtimeCertificates = new Map(await Promise.all(projects.map(async (project) => [project.directory, await runtimeCA(project)] as const)));
  const installCertificate = vendored ? undefined : await npmCertificate(discovered.directory);
  const network = vendored ? {} : installNetworkEnvironment();
  const runtimeCAInputs = new Set([...runtimeCertificates.values()].flatMap((value) => value?.files ?? []));
  for (const path of explicitCachePaths) {
    if (cacheDirectory && cacheDirectory !== path && (path.startsWith(`${cacheDirectory}/`) || cacheDirectory.startsWith(`${path}/`))) throw new Error("Explicit cache paths must not contain or be inside the managed cache");
    for (const other of [output, report, archive, imageRefs, options.baseLayout ? await canonicalOutput(options.baseLayout) : undefined, signingFile, ...signingPaths, installCache, assetCache, await runtimeCachePath(options.runtimeCache), ...await Promise.all((options.registry?.sensitivePaths ?? []).map(canonicalOutput)), ...runtimeCAInputs, ...(installCertificate?.files ?? [])]) {
      if (other && (path === other || path.startsWith(`${other}/`) || other.startsWith(`${path}/`))) throw new Error("Explicit cache paths overlap another input, output or cache");
    }
  }
  for (const path of explicitCachePaths) for (const other of explicitCachePaths) if (path !== other && path.startsWith(`${other}/`)) throw new Error("Explicit cache paths must not contain another cache");
  const exclusions = [...explicitCachePaths, options.baseLayout ? await canonicalOutput(options.baseLayout) : undefined, ...(installCertificate?.files ?? []), ...await Promise.all([network.NODE_EXTRA_CA_CERTS, network.SSL_CERT_FILE].filter((path): path is string => Boolean(path)).map(canonicalOutput)), await runtimeCachePath(options.runtimeCache), assetCache, signingFile, ...signingPaths, ...await Promise.all((options.registry?.sensitivePaths ?? []).map(canonicalOutput)), output, report, archive, imageRefs, cacheDirectory, ...Object.values(options.externalDepsByTarget ?? {}).flatMap((map) => Object.values(map)).concat(Object.values(options.externalDeps ?? {}), Object.values(options.baseSBOMs ?? {})).filter((value) => value.startsWith("layout:")).map((value) => resolve(value.slice(7))), installCache].filter((p): p is string => Boolean(p) && !runtimeCAInputs.has(p!));
  if (exclusions.some((path) => discovered.directory === path || discovered.directory.startsWith(`${path}/`))) throw new Error("Output/cache paths must not contain the source project");
  await assertReportNotInput(report, [
    ...["package.json", "bun.lock", "tsconfig.json", "jsconfig.json", ".npmrc", "bunfig.toml", ".bunkoignore"].map((name) => join(discovered.directory, name)),
    ...projects.flatMap((project) => [join(project.directory, "package.json"), ...Object.values(project.entrypoints ?? { default: project.entrypoint }).map((path) => join(project.directory, path))]),
    ...exclusions.filter((path) => path !== report && path !== imageRefs),
  ]);
  if (report) for (const project of projects) {
    const local = relative(project.directory, report);
    if (project.assets.some((pattern) => new Bun.Glob(pattern).match(local) || local.startsWith(`${pattern.replace(/\/$/, "")}/`))) throw new Error("Report overlaps a declared asset input");
  }
  const temporary = await realpath(await mkdtemp(join(tmpdir(), "bunko-invocation-")));
  const prepared: PreparedBuild[] = [];
  const finished = new Set<string>(), reports = new Set<string>();
  let reportSafe = true;
  const dispose = async (reason?: unknown) => {
    const retain = Boolean(reason && (typeof reason === "object" || typeof reason === "function") && (reason as Record<symbol, unknown>)[retainScratch]);
    if (!retain) await Promise.all(prepared.map((item) => item.dispose()));
    if (!retain) await rm(temporary, { recursive: true, force: true });
  };
  const failure = async (error: unknown) => {
    if (report && reportSafe && !reports.has(report)) await writeFailureReport(report, {
      schemaVersion: 3, status: "failed", error: error instanceof Error ? error.message : "Build failed",
      targets: projects.flatMap((project) => prepared.filter((item) => item.result.target === project.name).map((item) => item.result)),
      pendingTargets: projects.filter((project) => !finished.has(project.name)).map((project) => project.name),
    }, error, reports);
  };
  try {
    const source = join(temporary, "source");
    options.log?.(`Snapshotting ${discovered.workspace ? "workspace" : projects[0]!.name}\n`);
    const syntax = new SyntaxCache();
    const assetExclusions: string[] = [], explicitAssets = new Set<string>();
    const required = await requiredInputs(discovered.directory, projects, exclusions.filter((path) => path !== report), assetExclusions, explicitAssets);
    try { await assertReportNotInput(report, required.map((path) => join(discovered.directory, path))); }
    catch (error) { reportSafe = false; throw error; }
    const sourceDigest = await phase(options.progress, "snapshot", async () => snapshot(discovered.directory, source, exclusions, syntax, projects.filter((project) => project.dataPath).map((project) => join(project.targetPath, "bunkodata")), required, assetExclusions, projects.some((project) => project.mode === "source"), explicitAssets, false, vendored));
    if (vendored?.dangling.length) options.log?.(`Omitted ${vendored.dangling.length} dangling dependency link(s) inside node_modules (see report)\n`);
    for (const pkg of discovered.workspace?.packages ?? discovered.targets) {
      if (await readFile(join(source, pkg.path, "package.json"), "utf8") !== pkg.text) throw new Error("package.json changed while creating the snapshot; retry the build");
    }
    if (discovered.workspace) {
      const captured = await workspaceAt(source, discovered.workspace.packages[0]!);
      if (JSON.stringify(captured.packages.map((pkg) => pkg.path)) !== JSON.stringify(discovered.workspace.packages.map((pkg) => pkg.path))) throw new Error("Workspace membership changed while creating the snapshot; retry the build");
    }
    const registry = { ...options.registry, credentials: options.registry?.credentials ?? registryCredentials() };
    const mapped = new Map<string, Map<string, Awaited<ReturnType<typeof stageAssetMappings>>>>();
    for (const [index, project] of projects.entries()) {
      // Capture platform-independent inputs once even when image mappings are present.
      const shared = new Map<number, Awaited<ReturnType<typeof stageAssetMappings>>>();
      const staged = new Map<string, Awaited<ReturnType<typeof stageAssetMappings>>>();
      for (const [order, target] of project.platforms.entries()) {
        const combined: Awaited<ReturnType<typeof stageAssetMappings>> = { entries: [], materials: [] };
        for (const [mappingIndex, mapping] of project.assetMappings.entries()) {
          let selection = shared.get(mappingIndex);
          if (!selection) {
            selection = await stageAssetMappings([mapping], options.assetContexts ?? {}, join(temporary, "assets", String(index), String(order), String(mappingIndex)), [...exclusions, temporary],
              { platform: target, registry, cache: assetCache, offline: options.offline, reproducible: options.reproducible, temporary: join(temporary, "asset-work", String(index), String(order), String(mappingIndex)), log: options.log });
            if (!imageMapping(mapping)) shared.set(mappingIndex, selection);
          }
          combined.entries.push(...selection.entries); combined.materials.push(...selection.materials);
        }
        assertNoLayerCollision([combined.entries]);
        staged.set(platformKey(target), combined);
      }
      mapped.set(project.directory, staged);
    }
    const plan = vendored ? vendoredPlan(projects[0]!) : await dependencyPlan(projects[0]!, source, true, installCertificate), toolchain = await selectToolchain(options.bunPath);
    // The CLI already warns when it runs on Bun 1.3 itself; this covers a 1.3 toolchain selected from a newer host.
    // resolve and apply prepare each project group separately with one shared log: say it once per invocation.
    if (options.log && deprecatedBunVersion(toolchain.version) && !deprecatedBunVersion(Bun.version) && !toolchainNoticed.has(options.log)) { toolchainNoticed.add(options.log); options.log(`Selected toolchain: ${bunDeprecation}\n`); }
    for (const host of new Set(Object.values(plan.resolution).map((value) => new URL(value).host))) if (host !== "registry.npmjs.org") options.log?.(`Using configured npm registry host ${host}\n`);
    assertLockToolchain(plan, toolchain);
    for (const project of projects) assertToolchain(project.toolchainRequirements, toolchain);
    const toolchainDigest = await hashFile(toolchain.path), builder = await builderIdentity();
    // A vendored build reads neither the root lock nor bunfig.toml, so changing them alone does not make its source dirty.
    // An explicitly named checkout describes the whole repository, so its status is not narrowed to this project's inputs.
    const git = options.gitMetadata === false ? {} : options.gitMetadataFrom !== undefined ? await gitLabels(resolve(options.gitMetadataFrom), options.log, undefined, [], true)
      : await gitLabels(discovered.directory, options.log, undefined, vendored ? vendoredInstallInputs : []);
    const closures = new Map<string, Promise<Awaited<ReturnType<typeof dependencyClosure>>>>();
    const closureNotices = new Set<string>();
    const closure: BuildContext["closure"] = (selected, platform, iteration, notice) => {
      const key = JSON.stringify([selected.map((p) => p.targetPath), platform, iteration]);
      if (!closures.has(key)) closures.set(key, (async () => {
        const runtime = join(temporary, `closure-${closures.size}`);
        options.log?.(`Planning Linux dependency closure (${platform.architecture})\n`);
        await copyTree(source, runtime);
        await phase(options.progress, "install", () => installDependencies(runtime, plan, toolchain, platform, installCache, options.offline), undefined, `${platform.os}/${platform.architecture}`);
        const content = await dependencyClosure(runtime, selected[0]!.workdir.slice(1), platform, selected);
        if (iteration === 1) options.log?.(`Dependency closure: ${content.packages.length} packages, ${byteSize(content.packages.reduce((total, pkg) => total + pkg.bytes, 0))}${content.duplicates.length ? `; ${content.duplicates.length} duplicate versions (see report)` : ""}\n`);
        reportUndeclaredImports(content.undeclared, content.optionalUndeclared, selected, notice, closureNotices, iteration, (message) => options.log?.(message));
        return content;
      })());
      return closures.get(key)!;
    };
    const cachePersistence = {};
    const baseBlob = sharedBlobs(new BlobStore(join(temporary, "base-blobs")));
    const runtime = runtimePreparation(temporary, toolchain, { cache: options.localCache === false ? false : options.runtimeCache, offline: options.offline, log: options.log });
    const ordered = await mapJobs(projects, jobs, async (project) => {
      const input = await targetInputs(source, project, sourceDigest);
      const item = await phase(options.progress, "prepare", () => prepareBuild({ ...options, registry }, { baseBlob, runtime, signing, runtimeCertificate: runtimeCertificates.get(project.directory), mappedAssets: mapped.get(project.directory)!, syntax, vendored, builder, inputDigest: input.digest, inputPaths: input.paths, toolchainDigest, cachePersistence, project, source, sourceDigest, plan, toolchain, git, multiple, reports, sources, closure, closureNotices, closureProjects: sharedDeps ? projects : [project] }), project.name, undefined, project.directory);
      prepared.push(item); return item;
    }, { cancelOnFailure: true });
    prepared.splice(0, prepared.length, ...ordered);
    for (const item of prepared) item.result.syntaxValidation = { ...syntax.stats };
    const results = prepared.map((item) => item.result);
    let finishedOnce = false;
    return { results, dispose, finish: async () => {
      if (finishedOnce) throw new Error("Prepared targets may only be published once");
      finishedOnce = true;
      try {
        // No target is exported or published until every selected build succeeds.
        if (multiple && output && !options.dryRun) await exportLayouts(output, prepared.map((item) => ({ source: item.store, root: item.result.root, all: item.descriptors, refName: item.refName })));
        for (const item of prepared) { await phase(options.progress, "publish", () => item.finish(), item.result.target, undefined, item.targetKey); finished.add(item.result.target); }
        if (imageRefs) await writeReferences(imageRefs, results.map((result) => result.publication!.reference));
        if (!multiple && report && imageRefs) await writeReport(report, results[0], reports);
        if (multiple && report) await writeReport(report, { schemaVersion: 3, status: "success", targets: results }, reports);
        return results;
      } catch (error) { await failure(error); throw error; }
    } };
  } catch (error) {
    try { await failure(error); } finally { await dispose(error); }
    throw error;
  }
}
