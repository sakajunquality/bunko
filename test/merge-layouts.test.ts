import { afterEach, expect, test } from "bun:test";
import { readFile, realpath, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build as rawBuild } from "../packages/bunko/build.ts";
import { mergeLayouts } from "../packages/bunko/merge-layouts.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { canonicalJSON, sha256 } from "../packages/oci/digest.ts";
import { packLayer } from "../packages/oci/tar.ts";
import { media, type ImageIndex } from "../packages/oci/types.ts";
import { MockRegistry } from "./mock-registry.ts";
import { project, readJSON, temporary } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const amd64 = { os: "linux", architecture: "amd64" } as const, arm64 = { os: "linux", architecture: "arm64" } as const;
const build: typeof rawBuild = (options) => rawBuild({ localCache: false, registryCache: false, gitMetadata: false, push: false, ...options });

/** One base index for both platforms, so per-platform builds select from the same index as a combined build. */
async function dualBase(root: string): Promise<string> {
  const store = new BlobStore(root), manifests = [];
  for (const platform of [amd64, arm64]) {
    const item = (await packLayer(store, [{ path: "base-marker", type: "file", content: Buffer.from(`${platform.architecture}\n`) }], "assets", 0))!;
    const config = await store.put(canonicalJSON({ ...platform, config: { User: "65532:65532", Env: ["PATH=/usr/local/bin:/usr/bin:/bin"] }, rootfs: { type: "layers", diff_ids: [item.diffId] } }), media.config);
    manifests.push({ ...await store.put(canonicalJSON({ schemaVersion: 2, mediaType: media.manifest, config, layers: [item.descriptor] }), media.manifest), platform });
  }
  await writeFile(join(root, "oci-layout"), canonicalJSON({ imageLayoutVersion: "1.0.0" }));
  await writeFile(join(root, "index.json"), canonicalJSON({ schemaVersion: 2, mediaType: media.index, manifests }));
  return root;
}

async function fixture(extra: Record<string, unknown> = {}) {
  const root = await temporary(); roots.push(root);
  const source = await project(join(root, "app")), base = await dualBase(join(root, "base"));
  const one = (platform: string, output: string, more: Record<string, unknown> = {}) => build({ path: source, baseLayout: base, platform, output: join(root, output), ...extra, ...more });
  return { root, source, base, one };
}
const layoutIndex = async (directory: string) => JSON.parse(await readFile(join(directory, "index.json"), "utf8")) as ImageIndex;

test("per-platform layouts merge into the index a single multi-platform build produces", async () => {
  const f = await fixture();
  const amd = await f.one("linux/amd64", "amd64"), arm = await f.one("linux/arm64", "arm64"), all = await f.one("linux/amd64,linux/arm64", "all");
  const report = join(f.root, "merge.json");
  // Input order does not matter.
  const merged = await mergeLayouts({ inputs: [join(f.root, "arm64"), join(f.root, "amd64")], output: join(f.root, "merged"), report });
  expect(merged.root).toEqual(all.root);
  expect(merged.platforms.map((item) => [item.platform.architecture, item.manifest.digest])).toEqual([["amd64", amd.images[0]!.manifest.digest], ["arm64", arm.images[0]!.manifest.digest]]);
  expect(await layoutIndex(join(f.root, "merged"))).toEqual(await layoutIndex(join(f.root, "all")));
  const again = await mergeLayouts({ inputs: [join(f.root, "amd64"), join(f.root, "arm64")], output: join(f.root, "again") });
  expect(again.root).toEqual(merged.root);
  const written = await Bun.file(report).json();
  expect(written).toMatchObject({ schemaVersion: 1, command: "merge-layouts", status: "success", root: { digest: all.root.digest }, layout: join(await realpath(f.root), "merged") });
  expect(written.identity["org.bunko.source.digest"]).toBe(amd.sourceDigest);
  expect(Object.keys(written.identity)).not.toContain("org.bunko.base.digest");
  // The report may be rewritten, and the merged layout is an ordinary input to push-layout.
  const remote = new MockRegistry();
  const pushed = await mergeLayouts({ inputs: [join(f.root, "amd64"), join(f.root, "arm64")], repo: "registry.test/app", tags: ["v1"], registry: { fetcher: remote.fetch, credentials: async () => undefined }, report });
  expect(pushed.publication!.reference).toBe(`registry.test/app@${all.root.digest}`);
  expect(remote.manifests.has(`registry.test/app/v1`) || remote.manifests.has("app/v1")).toBe(true);
  expect((await Bun.file(report).json()).publication.published).toBe(true);
});

test("SBOMs stay attached to their platform manifests and provenance is restated for the merged index", async () => {
  const f = await fixture({ sbom: true, provenance: true });
  const amd = await f.one("linux/amd64", "amd64"), arm = await f.one("linux/arm64", "arm64");
  const merged = await mergeLayouts({ inputs: [join(f.root, "amd64"), join(f.root, "arm64")], output: join(f.root, "merged") });
  const sboms = (result: typeof amd) => result.attestations!.filter((item) => item.manifest.artifactType === "application/spdx+json").map((item) => item.manifest.digest);
  expect(merged.attachments.slice(0, 2).map((item) => [item.artifactType, item.manifest.digest, item.subject.digest])).toEqual([
    ["application/spdx+json", sboms(amd)[0]!, amd.images[0]!.manifest.digest], ["application/spdx+json", sboms(arm)[0]!, arm.images[0]!.manifest.digest]]);
  expect(merged.attachments).toHaveLength(3);
  const provenance = merged.attachments[2]!;
  expect([provenance.artifactType, provenance.subject.digest]).toEqual(["application/vnd.in-toto+json", merged.root.digest]);
  const index = await layoutIndex(join(f.root, "merged"));
  expect(index.manifests.map((item) => item.artifactType ?? "image")).toEqual(["image", "application/spdx+json", "application/spdx+json", "application/vnd.in-toto+json"]);
  const manifest = await readJSON<{ layers: { digest: `sha256:${string}`; mediaType: string; size: number }[] }>(join(f.root, "merged"), provenance.manifest);
  const statement = await readJSON<any>(join(f.root, "merged"), manifest.layers[0]!);
  expect(statement.subject).toEqual([{ name: "bunko.local/hello", digest: { sha256: merged.root.digest.slice(7) } }]);
  expect(statement.predicate.buildDefinition.buildType).toBe("https://github.com/sakajunquality/bunko/merge-layouts/v1");
  expect(statement.predicate.buildDefinition.resolvedDependencies.slice(0, 2)).toEqual([
    { uri: "urn:bunko:platform:linux/amd64", digest: { sha256: amd.images[0]!.manifest.digest.slice(7) } }, { uri: "urn:bunko:platform:linux/arm64/v8", digest: { sha256: arm.images[0]!.manifest.digest.slice(7) } }]);
  // Each original statement is embedded whole under its digest and still describes its own platform index.
  const byproducts = statement.predicate.runDetails.byproducts as { name: string; digest: { sha256: string }; content: string }[];
  expect(byproducts.map((item) => item.name)).toEqual(["provenance:linux/amd64", "provenance:linux/arm64/v8"]);
  for (const [item, result] of [[byproducts[0]!, amd], [byproducts[1]!, arm]] as const) {
    const bytes = Buffer.from(item.content, "base64");
    expect(sha256(bytes)).toBe(`sha256:${item.digest.sha256}`);
    expect(JSON.parse(bytes.toString()).subject[0].digest.sha256).toBe(result.root.digest.slice(7));
  }
  // push-layout accepts the merged layout with all of its referrers.
  const remote = new MockRegistry();
  const pushed = await mergeLayouts({ inputs: [join(f.root, "amd64"), join(f.root, "arm64")], repo: "registry.test/app", registry: { fetcher: remote.fetch, credentials: async () => undefined } });
  expect(pushed.publication!.published).toBe(true);
  // Provenance on some platforms only is a mixed build.
  await f.one("linux/arm64", "arm64-plain", { provenance: false });
  await expect(mergeLayouts({ inputs: [join(f.root, "amd64"), join(f.root, "arm64-plain")], output: join(f.root, "mixed") })).rejects.toThrow("has no provenance attestation");
});

test("layouts that are not builds of the same image are refused", async () => {
  const f = await fixture();
  await f.one("linux/amd64", "amd64"); await f.one("linux/arm64", "arm64"); await f.one("linux/amd64", "amd64-again"); await f.one("linux/amd64,linux/arm64", "all");
  const amd = join(f.root, "amd64"), arm = join(f.root, "arm64");
  await expect(mergeLayouts({ inputs: [amd], output: join(f.root, "x") })).rejects.toThrow("at least two layout directories");
  await expect(mergeLayouts({ inputs: [amd, amd], output: join(f.root, "x") })).rejects.toThrow("same layout directory twice");
  await expect(mergeLayouts({ inputs: [amd, arm] })).rejects.toThrow("requires --oci-layout, --repo, or both");
  await expect(mergeLayouts({ inputs: [amd, arm], output: join(f.root, "x"), tags: ["v1"] })).rejects.toThrow("--tag requires --repo");
  await expect(mergeLayouts({ inputs: [amd, arm], output: arm })).rejects.toThrow("cannot replace one of its inputs");
  await expect(mergeLayouts({ inputs: [amd, join(f.root, "amd64-again")], output: join(f.root, "x") })).rejects.toThrow(/amd64-again: linux\/amd64 is also in .*amd64; each platform may appear once/);
  await expect(mergeLayouts({ inputs: [arm, join(f.root, "all")], output: join(f.root, "x") })).rejects.toThrow("each platform may appear once");
  // A different source tree.
  await writeFile(join(f.source, "src/server.ts"), 'console.log("changed");\n');
  await f.one("linux/arm64", "arm64-changed");
  await expect(mergeLayouts({ inputs: [amd, join(f.root, "arm64-changed")], output: join(f.root, "x") })).rejects.toThrow(/not builds of the same image: label org\.bunko\.source\.digest is "sha256:[0-9a-f]+" for linux\/amd64 \(.*amd64\) and "sha256:[0-9a-f]+" for linux\/arm64\/v8/);
  // The same files with another command-line override: the source digest is equal, the configuration is not.
  await writeFile(join(f.source, "src/server.ts"), 'console.log("hello bunko");\n');
  await f.one("linux/arm64", "arm64-define", { define: { "process.env.FLAVOR": '"other"' } });
  await expect(mergeLayouts({ inputs: [amd, join(f.root, "arm64-define")], output: join(f.root, "x") })).rejects.toThrow("not builds of the same image: label org.bunko.config.digest is");
  await f.one("linux/arm64", "arm64-args", { runtimeArgs: ["--smol"] });
  await expect(mergeLayouts({ inputs: [amd, join(f.root, "arm64-args")], output: join(f.root, "x") })).rejects.toThrow("label org.bunko.config.digest is");
  await writeFile(join(f.source, "src/server.ts"), 'console.log("changed");\n');
  // A different base index.
  const other = await temporary(); roots.push(other);
  const base = await dualBase(join(other, "base"));
  await writeFile(join(base, "index.json"), canonicalJSON({ ...JSON.parse(await readFile(join(base, "index.json"), "utf8")), annotations: { variant: "other" } }));
  await build({ path: f.source, baseLayout: base, platform: "linux/arm64", output: join(f.root, "arm64-base") });
  await expect(mergeLayouts({ inputs: [amd, join(f.root, "arm64-base")], output: join(f.root, "x") })).rejects.toThrow("image index annotations differ");
  // A corrupted blob is caught while copying, and nothing is written. (A blob shared with an earlier input is taken from there.)
  const index = await layoutIndex(arm), rootIndex = await readJSON<ImageIndex>(arm, index.manifests[0]!);
  const manifest = await readJSON<{ layers: { digest: `sha256:${string}` }[] }>(arm, rootIndex.manifests[0]!);
  await writeFile(new BlobStore(arm).path(manifest.layers[0]!.digest), "tampered");
  await expect(mergeLayouts({ inputs: [amd, arm], output: join(f.root, "tampered") })).rejects.toThrow("Blob size mismatch");
  expect(await Bun.file(join(f.root, "tampered/index.json")).exists()).toBe(false);
});

test("provenance exposes different contents behind one asset context", async () => {
  const root = await temporary(); roots.push(root);
  const mapping = { context: "data", from: "config.json", to: "/app/config.json" };
  const source = await project(join(root, "app"), { bunko: { assetMappings: [mapping] } }), base = await dualBase(join(root, "base"));
  for (const [name, content] of [["one", "{}"], ["two", '{"other":true}']] as const) { await Bun.write(join(root, name, "config.json"), content); }
  const one = (platform: string, output: string, data: string, provenance: boolean) => build({ path: source, baseLayout: base, platform, output: join(root, output), assetContexts: { data: join(root, data) }, provenance });
  await one("linux/amd64", "amd64", "one", true); await one("linux/arm64", "arm64", "two", true); await one("linux/arm64", "arm64-same", "one", true);
  await expect(mergeLayouts({ inputs: [join(root, "amd64"), join(root, "arm64")], output: join(root, "x") })).rejects.toThrow("records different contents for urn:bunko:asset:data:0");
  expect((await mergeLayouts({ inputs: [join(root, "amd64"), join(root, "arm64-same")], output: join(root, "merged") })).platforms).toHaveLength(2);
});
