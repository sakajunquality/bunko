import { mkdtemp } from "../runtime/invocation.ts";
import { lstat, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { artifact } from "../oci/artifacts.ts";
import { BlobStore } from "../oci/blob-store.ts";
import { canonicalJSON, descriptor, object, sha256 } from "../oci/digest.ts";
import { assertOutputAvailable, canonicalOutput, exportLayout } from "../oci/layout.ts";
import { PublicationError, type Publication, type TagConflict } from "../oci/publish.ts";
import type { RegistryOptions } from "../oci/registry.ts";
import { LayoutSource } from "../oci/source.ts";
import { media, type Descriptor, type Platform } from "../oci/types.ts";
import { provenanceType } from "./attest.ts";
import { assertReportNotInput, assertReportWritable, writeFailureReport, writeReport } from "./build.ts";
import { VERSION } from "./config.ts";
import { platformKey } from "./platforms.ts";
import { pushLayout } from "./push-layout.ts";

export interface MergeLayoutsOptions { inputs: string[]; output?: string; repo?: string; tags?: string[]; registry?: RegistryOptions; report?: string; tagConflict?: TagConflict }
export interface MergedPlatform { platform: Platform; manifest: Descriptor; input: string }
export interface MergeLayoutsResult { root: Descriptor; refName: string; platforms: MergedPlatform[]; identity: Record<string, string>; attachments: { artifactType: string; manifest: Descriptor; subject: Descriptor }[]; layout?: string; publication?: Publication }

const refNameAnnotation = "org.opencontainers.image.ref.name";
/** Labels that differ per platform by design: the selected base manifest and the rebase record that embeds it. */
const platformLabels = new Set(["org.bunko.base.digest", "org.bunko.rebase.metadata"]);
/** Labels every platform of one build shares: bunko's own, and the source revision and repository. */
const identityLabel = (key: string) => key.startsWith("org.bunko.") ? !platformLabels.has(key) : key === "org.opencontainers.image.revision" || key === "org.opencontainers.image.source";
const platformName = (value: Platform) => `${value.os}/${value.architecture}${value.variant ? `/${value.variant}` : ""}`;

/**
 * Inputs a provenance statement records that the platforms of one build share: the lockfile, the runtime CA bundle
 * and asset materials other than per-platform image sources, such as the contents bound through --asset-context.
 * Labels do not cover these. A mapping restricted to one platform appears in that platform's statement only.
 */
function sharedMaterials(statement: Record<string, unknown>): Map<string, string> {
  const definition = object(object(statement.predicate ?? {}, "Provenance predicate").buildDefinition ?? {}, "Provenance build definition");
  const dependencies = Array.isArray(definition.resolvedDependencies) ? definition.resolvedDependencies as unknown[] : [];
  return new Map(dependencies.map((item) => object(item, "Provenance dependency")).filter((item) => typeof item.uri === "string" && /^urn:bunko:(?:lock$|runtime-ca$|asset:(?!image:))/.test(item.uri))
    .map((item) => [item.uri as string, Buffer.from(canonicalJSON(item.digest ?? null)).toString()]));
}

/**
 * Combine layouts that `bunko build --push=false --oci-layout` wrote for different platforms of one build into a
 * single image index. Platform manifests and their referrers keep their digests; the inputs must agree on what was built.
 */
export async function mergeLayouts(options: MergeLayoutsOptions): Promise<MergeLayoutsResult> {
  const tagConflict = options.tagConflict ?? "fail";
  if (!["fail", "skip"].includes(tagConflict)) throw new Error("Tag conflict policy must be fail or skip");
  if (options.inputs.length < 2) throw new Error("merge-layouts requires at least two layout directories");
  if (!options.output && !options.repo) throw new Error("merge-layouts requires --oci-layout, --repo, or both");
  if (options.tags?.length && !options.repo) throw new Error("--tag requires --repo");
  const report = options.report ? await canonicalOutput(options.report) : undefined;
  if (report) await assertReportWritable(report);
  const written = new Set<string>();
  const inputs = await Promise.all(options.inputs.map((path) => canonicalOutput(path)));
  if (new Set(inputs).size !== inputs.length) throw new Error("merge-layouts received the same layout directory twice");
  const output = options.output ? await canonicalOutput(options.output) : undefined;
  if (output && inputs.includes(output)) throw new Error("The merged layout cannot replace one of its inputs");
  await assertReportNotInput(report, [...inputs, ...(output ? [output] : [])]);
  if (output) await assertOutputAvailable(output);
  const temporary = await mkdtemp(join(tmpdir(), "bunko-merge-layouts-"));
  let result: MergeLayoutsResult | undefined;
  try {
    const store = new BlobStore(join(temporary, "store")), visited = new Map<string, Descriptor>();
    const platforms: (MergedPlatform & { entry: Record<string, unknown>; labels: Record<string, string> })[] = [];
    const carried: { artifactType: string; manifest: Descriptor; subject: Descriptor }[] = [];
    const statements: { input: string; platforms: string[]; bytes: Uint8Array; name: unknown; materials: Map<string, string> }[] = [];
    let annotations: string | undefined, refName: string | undefined, withoutProvenance: string | undefined;
    for (const [position, directory] of inputs.entries()) {
      const label = options.inputs[position]!, input = new BlobStore(directory);
      const fail = (message: string): never => { throw new Error(`${label}: ${message}`); };
      const index = object(JSON.parse(Buffer.from((await new LayoutSource(directory).root()).bytes).toString()), "Layout index");
      if (!Array.isArray(index.manifests) || index.manifests.length > 100_000) fail("invalid layout index");
      const listed = (index.manifests as unknown[]).map((entry) => ({ entry: object(entry, "Layout descriptor"), d: descriptor(entry) }));
      const roots = listed.filter(({ d }) => !d.artifactType);
      if (roots.length !== 1 || roots[0]!.d.mediaType !== media.index) fail("expected one image index, as bunko build writes with --oci-layout (a build with --no-index or several targets cannot be merged)");
      const root = roots[0]!;
      async function copy(d: Descriptor, depth = 0) {
        if (depth > 128 || visited.size > 100_000) fail("layout graph exceeds the supported bounds");
        const previous = visited.get(d.digest);
        if (previous) { if (previous.mediaType !== d.mediaType || previous.size !== d.size) fail("conflicting descriptors for one digest"); return; }
        visited.set(d.digest, { digest: d.digest, mediaType: d.mediaType, size: d.size });
        if (!(await lstat(input.path(d.digest)).catch(() => fail(`blob ${d.digest} is missing`))).isFile()) fail("layout blobs must be regular files");
        // copyFrom verifies the digest and size while copying.
        await store.copyFrom(input, d);
        if (d.mediaType === media.index || d.mediaType === media.manifest) {
          const value = object(JSON.parse(Buffer.from(await store.read(d)).toString()), "Layout manifest");
          if (value.schemaVersion !== 2 || value.mediaType !== d.mediaType) fail("invalid manifest schema");
          const children = d.mediaType === media.index ? value.manifests : [...(Array.isArray(value.layers) ? value.layers : []), value.config];
          if (!Array.isArray(children) || d.mediaType === media.manifest && !Array.isArray(value.layers)) fail("invalid manifest children");
          for (const child of children as unknown[]) await copy(descriptor(child), depth + 1);
        }
      }
      await copy(root.d);
      const rootValue = object(JSON.parse(Buffer.from(await store.read(root.d)).toString()), "Image index");
      const entries = rootValue.manifests as unknown[];
      if (!entries.length) fail("the image index lists no platform");
      // Everything the index states besides its platforms has to hold for the merged index too.
      const { manifests: _, ...rest } = rootValue;
      const shared = Buffer.from(canonicalJSON(rest)).toString();
      if (annotations !== undefined && annotations !== shared) fail(`image index annotations differ from ${options.inputs[0]} (for example the base image index); the layouts are not builds of the same image`);
      annotations = shared;
      const name = object(root.entry.annotations ?? {}, "Layout annotations")[refNameAnnotation];
      if (typeof name !== "string" || !name) fail(`the image index has no ${refNameAnnotation} annotation`);
      if (refName !== undefined && refName !== name) fail(`image name ${JSON.stringify(name)} differs from ${JSON.stringify(refName)} in ${options.inputs[0]}`);
      refName = name as string;
      const own = new Map<string, Descriptor>();
      for (const raw of entries) {
        const entry = object(raw, "Platform descriptor"), d = descriptor(entry), value = object(entry.platform ?? fail("a manifest in the image index has no platform"), "Platform");
        if (d.mediaType !== media.manifest || typeof value.os !== "string" || typeof value.architecture !== "string" || value.variant !== undefined && typeof value.variant !== "string") fail("unsupported platform entry in the image index");
        const platform: Platform = { os: value.os as string, architecture: value.architecture as string, ...(value.variant ? { variant: value.variant as string } : value.architecture === "arm64" ? { variant: "v8" } : {}) } as Platform;
        const existing = platforms.find((item) => platformKey(item.platform) === platformKey(platform));
        if (existing) fail(`${platformName(platform)} is also in ${existing.input}; each platform may appear once`);
        const manifest = object(JSON.parse(Buffer.from(await store.read(d)).toString()), "Image manifest"), config = object(JSON.parse(Buffer.from(await store.read(descriptor(manifest.config))).toString()), "Image config");
        if (config.os !== platform.os || config.architecture !== platform.architecture) fail(`the ${platformName(platform)} manifest holds a ${String(config.os)}/${String(config.architecture)} image`);
        const labels = Object.fromEntries(Object.entries(object(object(config.config ?? {}, "Image runtime config").Labels ?? {}, "Image labels")).filter(([key, value]) => identityLabel(key) && typeof value === "string")) as Record<string, string>;
        if (!labels["org.bunko.version"] || !labels["org.bunko.source.digest"]) fail(`the ${platformName(platform)} image was not built by bunko (it has no org.bunko.version and org.bunko.source.digest labels)`);
        own.set(d.digest, { digest: d.digest, mediaType: d.mediaType, size: d.size });
        platforms.push({ platform, manifest: { digest: d.digest, mediaType: d.mediaType, size: d.size, platform }, input: label, entry, labels });
      }
      let provenance = false;
      for (const { d } of listed.filter((item) => item !== root)) {
        await copy(d);
        const manifest = object(JSON.parse(Buffer.from(await store.read(d)).toString()), "Artifact manifest"), subject = descriptor(manifest.subject ?? fail(`artifact ${d.digest} has no subject`));
        const layers = Array.isArray(manifest.layers) ? manifest.layers as unknown[] : fail(`artifact ${d.digest} has no layers`);
        if (d.mediaType !== media.manifest || manifest.artifactType !== d.artifactType) fail(`artifact ${d.digest} does not match its descriptor`);
        const target = own.get(subject.digest);
        if (target) {
          if (target.size !== subject.size || target.mediaType !== subject.mediaType) fail(`artifact ${d.digest} names its subject inconsistently`);
          carried.push({ artifactType: d.artifactType!, manifest: { digest: d.digest, mediaType: d.mediaType, size: d.size, artifactType: d.artifactType }, subject: target });
        } else if (subject.digest === root.d.digest && d.artifactType === provenanceType && layers.length === 1 && !provenance) {
          // Provenance describes the input's own index, whose digest the merged index does not keep; it is restated below.
          const bytes = await store.read(descriptor(layers[0]));
          const statement = object(JSON.parse(Buffer.from(bytes).toString()), "Provenance statement"), subjects = Array.isArray(statement.subject) ? statement.subject as unknown[] : [];
          if (subjects.length !== 1 || object(object(subjects[0], "Provenance subject").digest, "Provenance subject digest").sha256 !== root.d.digest.slice(7)) fail("the provenance statement does not describe this layout's image index");
          statements.push({ input: label, platforms: [...own.keys()].map((digest) => platformName(platforms.find((item) => item.manifest.digest === digest && item.input === label)!.platform)), bytes, name: object(subjects[0], "Provenance subject").name, materials: sharedMaterials(statement) });
          provenance = true;
        } else fail(`artifact ${d.digest} (${d.artifactType}) refers to ${subject.digest === root.d.digest ? "the single-platform image index, whose digest the merged index does not keep" : "a subject outside this layout's image"}; it cannot be carried into the merged index`);
      }
      if (!provenance) withoutProvenance ??= label;
    }
    // One build, several hosts: every platform must report the same sources, configuration and tools.
    const first = platforms[0]!;
    for (const item of platforms.slice(1)) for (const key of [...new Set([...Object.keys(first.labels), ...Object.keys(item.labels)])].sort()) {
      if (first.labels[key] !== item.labels[key]) throw new Error(`The layouts are not builds of the same image: label ${key} is ${JSON.stringify(first.labels[key] ?? null)} for ${platformName(first.platform)} (${first.input}) and ${JSON.stringify(item.labels[key] ?? null)} for ${platformName(item.platform)} (${item.input})`);
    }
    if (statements.length && withoutProvenance !== undefined) throw new Error(`${withoutProvenance} has no provenance attestation while ${statements[0]!.input} has one; build every platform with --provenance or none`);
    const order = (a: string, b: string) => a < b ? -1 : a > b ? 1 : 0;
    platforms.sort((a, b) => order(platformKey(a.platform), platformKey(b.platform)));
    const root = await store.put(canonicalJSON({ ...JSON.parse(annotations!), manifests: platforms.map((item) => item.entry) }), media.index);
    const rank = new Map(platforms.map((item, index) => [item.manifest.digest, index]));
    carried.sort((a, b) => rank.get(a.subject.digest)! - rank.get(b.subject.digest)! || order(a.artifactType, b.artifactType) || order(a.manifest.digest, b.manifest.digest));
    const attachments = [...carried];
    const blobs = new Map(visited);
    if (statements.length) {
      if (new Set(statements.map((item) => JSON.stringify(item.name))).size !== 1) throw new Error("The provenance statements name different images");
      for (const item of statements.slice(1)) for (const [uri, value] of item.materials) {
        const expected = statements[0]!.materials.get(uri);
        if (expected !== undefined && expected !== value) throw new Error(`The layouts are not builds of the same image: the provenance of ${statements[0]!.input} and ${item.input} records different contents for ${uri} (a lockfile, runtime CA or asset input from outside the source tree)`);
      }
      statements.sort((a, b) => order(a.platforms.join(","), b.platforms.join(",")));
      const digest = (value: string) => ({ sha256: value.slice(7) });
      // The per-platform statements stay verifiable: each is embedded whole and named by its digest.
      const statement = { _type: "https://in-toto.io/Statement/v1", subject: [{ name: statements[0]!.name, digest: digest(root.digest) }], predicateType: "https://slsa.dev/provenance/v1", predicate: {
        buildDefinition: { buildType: "https://github.com/sakajunquality/bunko/merge-layouts/v1", externalParameters: { platforms: platforms.map((item) => item.platform) }, internalParameters: { builder: { version: VERSION } },
          resolvedDependencies: [...platforms.map((item) => ({ uri: `urn:bunko:platform:${platformName(item.platform)}`, digest: digest(item.manifest.digest) })), ...statements.map((item) => ({ uri: `urn:bunko:provenance:${item.platforms.join(",")}`, digest: digest(sha256(item.bytes)), mediaType: provenanceType }))] },
        runDetails: { builder: { id: "https://github.com/sakajunquality/bunko" }, metadata: {}, byproducts: statements.map((item) => ({ name: `provenance:${item.platforms.join(",")}`, digest: digest(sha256(item.bytes)), mediaType: provenanceType, content: Buffer.from(item.bytes).toString("base64") })) },
      } };
      const merged = await artifact(store, { digest: root.digest, mediaType: root.mediaType, size: root.size }, provenanceType, statement);
      for (const blob of merged.blobs) blobs.set(blob.digest, { digest: blob.digest, mediaType: blob.mediaType, size: blob.size });
      attachments.push({ artifactType: provenanceType, manifest: merged.manifest, subject: merged.subject });
    }
    // Artifact descriptors are listed in the layout index; every other blob is only copied.
    for (const item of attachments) blobs.set(item.manifest.digest, item.manifest);
    const identity = Object.fromEntries(Object.entries(first.labels).sort(([a], [b]) => order(a, b)));
    result = { root, refName: refName!, platforms: platforms.map(({ platform, manifest, input }) => ({ platform, manifest, input })), identity, attachments };
    const layout = output ?? join(temporary, "layout");
    await exportLayout(store, layout, root, [...blobs.values()].filter((d) => !d.artifactType).concat(attachments.map((item) => item.manifest)), refName!);
    if (output) result.layout = output;
    if (options.repo) result.publication = await pushLayout(layout, options.repo, options.tags ?? [], options.registry ?? {}, undefined, tagConflict);
    if (report) await writeReport(report, { schemaVersion: 1, command: "merge-layouts", status: "success", ...result }, written);
    return result;
  } catch (error) {
    const publication = result?.publication ?? (error instanceof PublicationError ? error.result : undefined);
    if (report && !written.has(report)) await writeFailureReport(report, { schemaVersion: 1, command: "merge-layouts", status: "failed", ...(result ?? {}), ...(publication ? { publication } : {}), error: error instanceof Error ? error.message : "Layout merge failed" }, error);
    throw error;
  } finally { await rm(temporary, { recursive: true, force: true }); }
}
