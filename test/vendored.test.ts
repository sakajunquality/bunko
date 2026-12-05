import { afterEach, expect, test } from "bun:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmod, lstat, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { build, type BuildResult } from "../packages/bunko/build.ts";
import { loadProject } from "../packages/bunko/config.ts";
import { closureReport } from "../packages/bunko/closure-report.ts";
import { checkConfig } from "../packages/bunko/diagnostics.ts";
import { snapshot } from "../packages/bunko/files.ts";
import { provenance, provenanceType, sbomType, spdx, vendoredOrigin } from "../packages/bunko/attest.ts";
import { rebaseSpdx } from "../packages/bunko/rebase-attest.ts";
import { assertNoDependencyPrivateKey, binaryFormat, CaptureBudget, npmListAllows, platformExclusion, PrivateKeyScanner, VendoredCapture, vendoredDependencies } from "../packages/bunko/vendored.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { canonicalJSON } from "../packages/oci/digest.ts";
import { LayoutSource, resolveBase } from "../packages/oci/source.ts";
import type { ImageIndex, Platform } from "../packages/oci/types.ts";
import { baseLayout, inspectTar, readJSON, temporary } from "./helpers.ts";
import { rebaseBase, rebaseRuntime } from "./rebase-fixture.ts";
import { workspaceFixture } from "./workspace-fixture.ts";
import { command } from "./command.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function root() { const directory = await temporary(); roots.push(directory); return directory; }
const amd64: Platform = { os: "linux", architecture: "amd64" }, arm64: Platform = { os: "linux", architecture: "arm64" };
const store = "node_modules/.pnpm";

async function file(path: string, content: string | Buffer) { await mkdir(dirname(path), { recursive: true }); await writeFile(path, content); }
async function link(target: string, path: string) { await mkdir(dirname(path), { recursive: true }); await symlink(target, path); }
async function pkg(source: string, path: string, manifest: Record<string, unknown>, files: Record<string, string | Buffer> = {}) {
  await file(join(source, path, "package.json"), JSON.stringify(manifest));
  for (const [name, content] of Object.entries(files)) await file(join(source, path, name), content);
}
function elf(machine: number) {
  const bytes = Buffer.alloc(64); Buffer.from([127, 69, 76, 70, 2, 1]).copy(bytes);
  bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(machine, 18); bytes.writeUInt16LE(56, 54); return bytes;
}
const macho = () => Buffer.concat([Buffer.from([0xcf, 0xfa, 0xed, 0xfe]), Buffer.alloc(60)]);
function pe() { const bytes = Buffer.alloc(128); bytes.write("MZ"); bytes.writeUInt32LE(64, 0x3c); bytes.write("PE\0\0", 64, "latin1"); return bytes; }

/** A pnpm-style traced tree with three node_modules roots, a workspace package built into regular files and a dangling hoist link. */
async function fixture(directory: string, bunko: Record<string, unknown> = {}) {
  const source = join(directory, "source");
  await file(join(source, "package.json"), JSON.stringify({ name: "vendored-app", dependencies: { "dep-alpha": "catalog:", "shared-lib": "workspace:*" }, bunko: { mode: "source", depsSource: "vendored", entrypoint: "apps/web/server.js", ...bunko } }));
  await file(join(source, ".gitignore"), "*.log\n");
  await file(join(source, "bun.lock"), "not a lock {");
  await pkg(source, `${store}/dep-alpha@1.0.0/node_modules/dep-alpha`, { name: "dep-alpha", version: "1.0.0", license: "MIT", main: "index.js" },
    { "index.js": 'module.exports = "alpha+" + require("dep-beta");', ".gitignore": "*.js\n", "notes.log": "kept under node_modules" });
  await link("../../dep-beta@2.0.0/node_modules/dep-beta", join(source, store, "dep-alpha@1.0.0/node_modules/dep-beta"));
  await pkg(source, `${store}/dep-beta@2.0.0/node_modules/dep-beta`, { name: "dep-beta", version: "2.0.0", license: "Apache-2.0", main: "index.js" }, { "index.js": 'module.exports = "beta";' });
  await link(".pnpm/dep-alpha@1.0.0/node_modules/dep-alpha", join(source, "node_modules/dep-alpha"));
  await link("../dep-alpha@1.0.0/node_modules/dep-alpha", join(source, store, "node_modules/dep-alpha"));
  await link("../dep-untraced@1.0.0/node_modules/dep-untraced", join(source, store, "node_modules/dep-untraced"));
  await file(join(source, "apps/web/server.js"), 'const alpha = require("dep-alpha"); const beta = require("./.next/node_modules/dep-beta-0123abcd"); const shared = require("../../packages/shared/dist/index.js"); console.log(alpha, beta, shared);\n');
  await link("../../../node_modules/.pnpm/dep-alpha@1.0.0/node_modules/dep-alpha", join(source, "apps/web/node_modules/dep-alpha"));
  await link("../../../../node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta", join(source, "apps/web/.next/node_modules/dep-beta-0123abcd"));
  await file(join(source, "packages/shared/dist/index.js"), 'module.exports = "shared";\n');
  return source;
}

async function run(result: BuildResult, directory: string, layers = result.layers) {
  await mkdir(directory);
  const blobs = new BlobStore(result.layout!);
  await command(["python3", "-c", "import sys,tarfile\nfor p in sys.argv[2:]:\n with tarfile.open(p) as t:t.extractall(sys.argv[1],filter='data')", directory, ...layers.map((layer) => blobs.path(layer.descriptor.digest))]);
  const config = JSON.parse(Buffer.from(await blobs.read(result.config)).toString()).config;
  const args = [...config.Entrypoint.slice(1), ...config.Cmd].map((value: string) => value.startsWith("/") ? join(directory, value) : value);
  const child = Bun.spawn([process.execPath, ...args], { cwd: join(directory, config.WorkingDir), env: { PATH: process.env.PATH!, BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" }, stdout: "pipe", stderr: "pipe" });
  const [out, error, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (exit) throw new Error(error);
  return out.trim();
}

async function capture(directory: string, source: string, limits?: { entries: number; bytes: number }) {
  const result = new VendoredCapture(limits), destination = join(directory, `snapshot-${Math.random().toString(36).slice(2)}`);
  await snapshot(await realpath(source), destination, [], undefined, [], ["package.json"], [], true, new Set(), false, result);
  return { capture: result, destination };
}

const options = (source: string, base: string, directory: string, name: string) => ({ path: source, baseLayout: base, push: false, gitMetadata: false, registryCache: false, cacheDir: join(directory, "cache"), output: join(directory, name) });
const layer = (result: BuildResult, kind: string) => result.layers.find((item) => item.kind === kind);

test("vendored pnpm tree with three node_modules roots builds with relative links and disjoint deps/app layers", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const result = await build({ ...options(source, base, directory, "image"), report: join(directory, "report.json") });
  expect(await run(result, join(directory, "run"))).toBe("alpha+beta beta shared");
  expect(result.layers.map((item) => item.kind)).toEqual(["deps", "app"]);
  const blobs = new BlobStore(result.layout!);
  const deps = await inspectTar(blobs.path(layer(result, "deps")!.descriptor.digest)), app = await inspectTar(blobs.path(layer(result, "app")!.descriptor.digest));
  const links = deps.filter((entry) => entry.linkname);
  expect(links.map((entry) => [entry.name, entry.linkname])).toEqual([
    ["app/apps/web/.next/node_modules/dep-beta-0123abcd", "../../../../node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta"],
    ["app/apps/web/node_modules/dep-alpha", "../../../node_modules/.pnpm/dep-alpha@1.0.0/node_modules/dep-alpha"],
    ["app/node_modules/.pnpm/dep-alpha@1.0.0/node_modules/dep-beta", "../../dep-beta@2.0.0/node_modules/dep-beta"],
    ["app/node_modules/.pnpm/node_modules/dep-alpha", "../dep-alpha@1.0.0/node_modules/dep-alpha"],
    ["app/node_modules/dep-alpha", ".pnpm/dep-alpha@1.0.0/node_modules/dep-alpha"],
  ]);
  const names = new Set(deps.map((entry) => entry.name));
  for (const entry of links) {
    expect(entry.linkname.startsWith("/")).toBe(false);
    expect(names.has(join(dirname(entry.name), entry.linkname))).toBe(true);
  }
  const files = (entries: typeof deps) => entries.filter((entry) => entry.linkname || entry.content !== null).map((entry) => entry.name);
  expect(files(deps).every((name) => name.split("/").includes("node_modules"))).toBe(true);
  expect(files(app).some((name) => name.split("/").includes("node_modules"))).toBe(false);
  expect(files(deps).filter((name) => files(app).includes(name))).toEqual([]);
  // gitignore rules, including one shipped inside a package, do not apply below node_modules; bun.lock is not packaged.
  expect(names.has("app/node_modules/.pnpm/dep-alpha@1.0.0/node_modules/dep-alpha/index.js")).toBe(true);
  expect(names.has("app/node_modules/.pnpm/dep-alpha@1.0.0/node_modules/dep-alpha/notes.log")).toBe(true);
  expect(files(app)).not.toContain("app/bun.lock");
  // Trust marking: label, report fields, SBOM origin and provenance wording.
  const config = await readJSON<{ config: { Labels: Record<string, string> } }>(result.layout!, result.config);
  expect(config.config.Labels["org.bunko.dependencies.origin"]).toBe("vendored");
  // The rebase capsule owns the label as an explicit key, so a rebased image keeps the origin marker.
  expect(JSON.parse(config.config.Labels["org.bunko.rebase.metadata"]!).ownership.labels.explicitKeys).toContain("org.bunko.dependencies.origin");
  const report = JSON.parse(await readFile(join(directory, "report.json"), "utf8"));
  expect(report.depsSource).toBe("vendored");
  expect(report.vendored.danglingLinks).toEqual([{ path: "node_modules/.pnpm/node_modules/dep-untraced", target: "node_modules/.pnpm/dep-untraced@1.0.0/node_modules/dep-untraced" }]);
  expect(report.images[0].vendored).toEqual({ omittedPackages: [], omittedLinks: [], omittedAddons: [], nativeRequired: { status: "unchecked", declared: [], instances: [] } });
  expect(result.images[0]!.inventory.map((item) => [item.name, item.version, item.origin])).toEqual([["dep-alpha", "1.0.0", "vendored"], ["dep-beta", "2.0.0", "vendored"]]);
  const document = spdx("vendored-app", result.images[0]!, 0);
  expect(document.comment).toContain("not verified against a lockfile");
  expect(document.packages.find((item) => item.name === "dep-alpha")).toMatchObject({ sourceInfo: expect.stringContaining("origin: vendored"), licenseDeclared: "MIT" });
  const statement = provenance(result);
  expect(statement.predicate.buildDefinition.externalParameters).toMatchObject({ dependencies: { source: "vendored", lockVerified: false } });
  expect(JSON.stringify(statement)).toContain("host-supplied dependency bytes");
  expect(JSON.stringify(statement)).not.toContain("urn:bunko:lock");
});

test("duplicate instances of one name@version are inventoried per instance and marked in the emitted SBOM and provenance", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  // A second, physically separate copy of dep-beta@2.0.0 nested below another package.
  await pkg(source, `${store}/dep-alpha@1.0.0/node_modules/dep-alpha/node_modules/dep-beta`, { name: "dep-beta", version: "2.0.0", license: "MIT" }, { "index.js": "module.exports = 'beta';\n" });
  const result = await build({ ...options(source, base, directory, "image"), sbom: true, provenance: true });
  expect(result.images[0]!.inventory.map((item) => [item.name, item.version, item.origin])).toEqual([["dep-alpha", "1.0.0", "vendored"], ["dep-beta", "2.0.0", "vendored"], ["dep-beta", "2.0.0", "vendored"]]);
  const blobs = new BlobStore(result.layout!), payloads: Record<string, any> = {};
  for (const item of result.attestations!) {
    const manifest = JSON.parse(Buffer.from(await blobs.read(item.manifest)).toString());
    payloads[manifest.artifactType] = JSON.parse(Buffer.from(await blobs.read(manifest.layers[0])).toString());
  }
  const sbom = payloads[sbomType], statement = payloads[provenanceType];
  expect(sbom.comment).toContain("not verified against a lockfile");
  const betas = sbom.packages.filter((item: { name: string }) => item.name === "dep-beta");
  expect(betas).toHaveLength(1);
  expect(betas[0].sourceInfo).toContain("origin: vendored; 2 packaged instance(s)");
  expect(betas[0].sourceInfo).toContain("not lock-verified");
  // The instances declare Apache-2.0 and MIT; both declarations are kept.
  expect(betas[0].licenseDeclared).toBe("Apache-2.0 AND MIT");
  expect(betas[0].sourceInfo).toContain("instances declare different licenses: Apache-2.0, MIT");
  // Rebase regeneration keeps the origin statement, the combined declaration and the document marker.
  const rebased = rebaseSpdx(sbom, result.manifest, result.manifest, amd64, 0) as typeof sbom;
  expect(rebased.comment).toContain("Runtime dependencies are vendored");
  const rebasedBeta = rebased.packages.find((item: { name: string }) => item.name === "dep-beta");
  expect(rebasedBeta.sourceInfo).toBe(betas[0].sourceInfo);
  expect(rebasedBeta.licenseDeclared).toBe("Apache-2.0 AND MIT");
  // Rebase keeps only statements the writer can emit: other text is dropped, a malformed origin statement fails.
  const rewrite = (change: (item: Record<string, any>) => Record<string, any>) => rebaseSpdx({ ...sbom, packages: sbom.packages.map((item: Record<string, any>) => item.name === "dep-beta" ? change(item) : item) }, result.manifest, result.manifest, amd64, 0) as typeof sbom;
  expect(rewrite((item) => ({ ...item, sourceInfo: "observed elsewhere" })).packages.find((item: { name: string }) => item.name === "dep-beta")).not.toHaveProperty("sourceInfo");
  for (const change of [
    (item: Record<string, any>) => ({ ...item, sourceInfo: "origin: vendored; free text" }),
    (item: Record<string, any>) => ({ ...item, sourceInfo: item.sourceInfo.replace("2 packaged instance(s)", "1 packaged instance(s)") }),
    (item: Record<string, any>) => ({ ...item, sourceInfo: item.sourceInfo.replace("Apache-2.0, MIT", "MIT, Apache-2.0") }),
    (item: Record<string, any>) => ({ ...item, licenseDeclared: "MIT" }),
    (item: Record<string, any>) => ({ ...item, sourceInfo: item.sourceInfo.replace("; instances declare different licenses: Apache-2.0, MIT", "") }),
    // A conflict clause naming one license is not something the writer emits, whatever follows.
    (item: Record<string, any>) => ({ ...item, licenseDeclared: "MIT", sourceInfo: "origin: vendored; 2 packaged instance(s); name, version and license are self-reported by package.json and not lock-verified; instances declare different licenses: MIT" }),
    (item: Record<string, any>) => ({ ...item, sourceInfo: `${item.sourceInfo}; trailing claim` }),
    // The SBOM carries no evidence annotation, so no evidence suffix can be valid.
    (item: Record<string, any>) => ({ ...item, sourceInfo: `${item.sourceInfo}; Bunko observed package states` }),
  ]) expect(() => rewrite(change)).toThrow("Invalid vendored origin statement in SPDX package");
  // The instance count is bounded by the capture entry limit and validated without per-instance work.
  const originText = (count: string) => `origin: vendored; ${count} packaged instance(s); name, version and license are self-reported by package.json and not lock-verified`;
  expect(vendoredOrigin(originText("200000"), "MIT", "SPDXRef-Package-x")).toBe(originText("200000"));
  // With evidence, the suffix must be exactly the text the writer derives from the package's validated evidence.
  const derived = "Bunko package build evidence omitted by the document size limit; inclusion detail is unknown.";
  expect(vendoredOrigin(`${originText("3")}; ${derived}`, "MIT", "SPDXRef-Package-x", derived)).toBe(originText("3"));
  for (const info of [originText("3"), `${originText("3")}; Bunko observed package states`, `${originText("3")}; ${derived} extra`]) expect(() => vendoredOrigin(info, "MIT", "SPDXRef-Package-x", derived)).toThrow("Invalid vendored origin statement");
  const started = performance.now();
  for (const count of ["200001", "999999999", "99999999999999999999"]) expect(() => vendoredOrigin(`${originText(count)}; instances declare different licenses: Apache-2.0, MIT`, "Apache-2.0 AND MIT", "SPDXRef-Package-x")).toThrow("Invalid vendored origin statement");
  expect(performance.now() - started).toBeLessThan(1000);
  // The document marker follows the dependency source, not the inventory: a tree with no versioned package keeps it.
  expect(spdx("vendored-app", { ...result.images[0]!, inventory: [] }, 0).comment).toContain("Runtime dependencies are vendored");
  expect(sbom.packages.find((item: { name: string }) => item.name === "dep-alpha").sourceInfo).toContain("origin: vendored; 1 packaged instance(s)");
  expect(statement.predicate.buildDefinition.externalParameters.dependencies).toEqual({ source: "vendored", lockVerified: false, statement: expect.stringContaining("no lockfile digest verifies them") });
  expect(statement.predicate.buildDefinition.resolvedDependencies.some((item: { uri: string }) => item.uri === "urn:bunko:lock")).toBe(false);
});

test("a dependency-only change reuses the application layer and replaces the deps layer", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const first = await build(options(source, base, directory, "first"));
  await writeFile(join(source, store, "dep-beta@2.0.0/node_modules/dep-beta/index.js"), 'module.exports = "beta-two";');
  const second = await build(options(source, base, directory, "second"));
  expect(layer(second, "app")!.descriptor.digest).toBe(layer(first, "app")!.descriptor.digest);
  expect(second.cache.find((event) => event.kind === "app")!.status).toBe("local");
  expect(layer(second, "deps")!.descriptor.digest).not.toBe(layer(first, "deps")!.descriptor.digest);
  expect(second.sourceDigest).not.toBe(first.sourceDigest);
  expect(await run(second, join(directory, "run"))).toBe("alpha+beta-two beta-two shared");
});

test("a package only for another platform leaves the deps layer unchanged and is reported as omitted", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const first = await build(options(source, base, directory, "first"));
  await pkg(source, `${store}/dep-native-darwin-arm64@1.0.0/node_modules/dep-native-darwin-arm64`, { name: "dep-native-darwin-arm64", version: "1.0.0", os: ["darwin"], cpu: ["arm64"] }, { "addon.node": macho(), "tool": macho() });
  await link("../dep-native-darwin-arm64@1.0.0/node_modules/dep-native-darwin-arm64", join(source, store, "node_modules/dep-native-darwin-arm64"));
  const logs: string[] = [];
  const second = await build({ ...options(source, base, directory, "second"), log: (message) => logs.push(message) });
  expect(layer(second, "deps")!.descriptor.digest).toBe(layer(first, "deps")!.descriptor.digest);
  expect(second.cache.find((event) => event.kind === "deps")!.status).toBe("local");
  expect(second.images[0]!.vendored!.omittedPackages).toEqual([{ path: `${store}/dep-native-darwin-arm64@1.0.0/node_modules/dep-native-darwin-arm64`, name: "dep-native-darwin-arm64", version: "1.0.0", reason: "os", declared: ["darwin"], constrained: true }]);
  expect(second.images[0]!.vendored!.omittedLinks).toEqual([{ path: `${store}/node_modules/dep-native-darwin-arm64`, target: `${store}/dep-native-darwin-arm64@1.0.0/node_modules/dep-native-darwin-arm64`, reason: "omitted-package" }]);
  expect(logs.join("")).toContain("BUNKO_VENDORED_NATIVE_UNCHECKED");
});

/** A native package with per-platform companions declared as optional dependencies. */
async function nativeFixture(source: string) {
  const companions = [["linux-x64", { os: ["linux"], cpu: ["x64"], libc: ["glibc"] }, elf(62)], ["linux-arm64", { os: ["linux"], cpu: ["arm64"] }, elf(183)], ["linuxmusl-x64", { os: ["linux"], cpu: ["x64"], libc: ["musl"] }, elf(62)], ["darwin-arm64", { os: ["darwin"], cpu: ["arm64"] }, macho()]] as const;
  await pkg(source, `${store}/dep-native@1.0.0/node_modules/dep-native`, { name: "dep-native", version: "1.0.0", main: "index.js", optionalDependencies: Object.fromEntries(companions.map(([name]) => [`dep-native-${name}`, "1.0.0"])) }, { "index.js": "module.exports = 1;" });
  for (const [name, fields, binary] of companions) {
    await pkg(source, `${store}/dep-native-${name}@1.0.0/node_modules/dep-native-${name}`, { name: `dep-native-${name}`, version: "1.0.0", ...fields }, { "native.node": binary });
    await link(`../../dep-native-${name}@1.0.0/node_modules/dep-native-${name}`, join(source, store, `dep-native@1.0.0/node_modules/dep-native-${name}`));
  }
  await link(".pnpm/dep-native@1.0.0/node_modules/dep-native", join(source, "node_modules/dep-native"));
}

test("nativeRequired resolves platform companions and a tightened declaration fails even with warm caches", async () => {
  const directory = await root(), source = await fixture(directory, { nativeRequired: ["dep-native"] }), base = await baseLayout(join(directory, "base"));
  await nativeFixture(source);
  const first = await build(options(source, base, directory, "first"));
  expect(first.images[0]!.vendored!.nativeRequired).toEqual({ status: "resolved", declared: ["dep-native"], instances: [{ name: "dep-native", version: "1.0.0", path: `${store}/dep-native@1.0.0/node_modules/dep-native`, resolved: ["dep-native-linux-x64"] }] });
  expect(first.images[0]!.vendored!.omittedPackages.map((item) => [item.name, item.reason])).toEqual([["dep-native-darwin-arm64", "os"], ["dep-native-linux-arm64", "cpu"], ["dep-native-linuxmusl-x64", "libc"]]);
  const warm = await build({ ...options(source, base, directory, "warm"), report: join(directory, "warm.json") });
  expect(warm.cache.filter((event) => ["deps", "app"].includes(event.kind)).map((event) => event.status)).toEqual(["local", "local"]);
  // The check ran on the cache hit: the report still carries the resolution result.
  expect(JSON.parse(await readFile(join(directory, "warm.json"), "utf8")).images[0].vendored.nativeRequired).toEqual(first.images[0]!.vendored!.nativeRequired);
  // The deps identity does not include nativeRequired, so the deps layer stays a cache hit; the check still runs first and fails.
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  manifest.bunko.nativeRequired = ["dep-native", "dep-alpha"]; await writeFile(join(source, "package.json"), JSON.stringify(manifest));
  // Changing nativeRequired changes package.json, which is application input; the deps layer identity is unchanged.
  await expect(build(options(source, base, directory, "tight"))).rejects.toThrow("nativeRequired package dep-alpha at node_modules/.pnpm/dep-alpha@1.0.0/node_modules/dep-alpha resolves no platform-constrained optional dependency for linux/amd64");
  expect(await lstat(join(directory, "tight")).then(() => true, () => false)).toBe(false);
  // The same frozen capture, planned twice: only the declaration differs, and the second plan fails.
  const { capture: frozen, destination: frozenCopy } = await capture(directory, source);
  expect((await vendoredDependencies(frozen, frozenCopy, "app", amd64, "glibc", ["dep-native"])).report.nativeRequired.status).toBe("resolved");
  await expect(vendoredDependencies(frozen, frozenCopy, "app", amd64, "glibc", ["dep-native", "dep-alpha"])).rejects.toThrow("nativeRequired package dep-alpha");
  manifest.bunko.nativeRequired = ["dep-missing"]; await writeFile(join(source, "package.json"), JSON.stringify(manifest));
  await expect(build(options(source, base, directory, "missing"))).rejects.toThrow("nativeRequired package dep-missing has no instance in the vendored tree");
});

test("musl selects the musl companion and multi-platform builds share one capture with per-platform deps layers", async () => {
  const directory = await root(), source = await fixture(directory, { nativeRequired: ["dep-native"] });
  await nativeFixture(source);
  const base = await baseLayout(join(directory, "base")), arm = await baseLayout(join(directory, "arm"), arm64);
  const index = JSON.parse(await readFile(join(base, "index.json"), "utf8")) as ImageIndex;
  const selected = await resolveBase(new LayoutSource(arm), arm64, new BlobStore(join(directory, "arm-store")));
  for (const d of [selected.descriptor, selected.manifest.config, ...selected.manifest.layers]) await new BlobStore(base).copyFrom(new BlobStore(arm), d);
  index.manifests.push({ ...selected.descriptor, platform: arm64 }); await writeFile(join(base, "index.json"), canonicalJSON(index));
  const result = await build({ ...options(source, base, directory, "multi"), platform: "linux/amd64,linux/arm64", verifyDeterministic: true });
  const root_ = await readJSON<ImageIndex>(result.layout!, result.root);
  expect(root_.manifests.map((item) => item.platform?.architecture)).toEqual(["amd64", "arm64"]);
  const [x64, a64] = result.images;
  expect(x64!.vendored!.nativeRequired.instances[0]!.resolved).toEqual(["dep-native-linux-x64"]);
  expect(a64!.vendored!.nativeRequired.instances[0]!.resolved).toEqual(["dep-native-linux-arm64"]);
  const blobs = new BlobStore(result.layout!);
  const listing = async (image: typeof x64) => (await command(["python3", "-c", "import sys,tarfile\nprint('\\n'.join(tarfile.open(sys.argv[1]).getnames()))", blobs.path(image!.layers.find((item) => item.kind === "deps")!.descriptor.digest)])).trim().split("\n");
  const [left, right] = [await listing(x64), await listing(a64)];
  // The two deps layers differ only by the companion package each platform keeps and the link to it.
  const only = (a: string[], b: string[]) => a.filter((name) => !b.includes(name));
  expect(only(left, right).length).toBeGreaterThan(0); expect(only(right, left).length).toBeGreaterThan(0);
  expect(only(left, right).every((name) => name.includes("dep-native-linux-x64"))).toBe(true);
  expect(only(right, left).every((name) => name.includes("dep-native-linux-arm64"))).toBe(true);
  expect(only(left, right)).toContain("app/node_modules/.pnpm/dep-native@1.0.0/node_modules/dep-native-linux-x64");
  expect(x64!.layers.find((item) => item.kind === "app")!.descriptor.digest).toBe(a64!.layers.find((item) => item.kind === "app")!.descriptor.digest);
  const { capture: captured, destination } = await capture(directory, source);
  const musl = await vendoredDependencies(captured, destination, "app", amd64, "musl", ["dep-native"]);
  expect(musl.report.nativeRequired.instances[0]!.resolved).toEqual(["dep-native-linuxmusl-x64"]);
  expect(musl.report.omittedPackages.map((item) => [item.name, item.reason])).toEqual([["dep-native-darwin-arm64", "os"], ["dep-native-linux-arm64", "cpu"], ["dep-native-linux-x64", "libc"]]);
});

test("bun.lock at the root is ignored by the snapshot digest and the image", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const first = await build(options(source, base, directory, "first"));
  await writeFile(join(source, "bun.lock"), JSON.stringify({ lockfileVersion: 1, workspaces: {}, packages: {} }));
  const second = await build(options(source, base, directory, "second"));
  expect(second.sourceDigest).toBe(first.sourceDigest);
  expect(second.root.digest).toBe(first.root.digest);
  const report = await checkConfig({ path: source });
  expect(report.targets[0]).toMatchObject({ depsSource: "vendored", vendored: { ignoredInputs: ["bun.lock"], undeclaredImports: "not-performed", moduleLocations: "not-performed" } });
  expect(report.unchecked.join("\n")).toContain("undeclared-import and module-location analysis are not performed");
  expect((await checkConfig({ path: source, deep: true })).status).toBe("valid");
  // Each present install-only input is reported, in JSON and text.
  await rm(join(source, "bun.lock")); await file(join(source, "bunfig.toml"), "[install]\n");
  expect((await checkConfig({ path: source })).targets[0]!.vendored!.ignoredInputs).toEqual(["bunfig.toml"]);
  const text = Bun.spawn([process.execPath, "packages/bunko/cli.ts", "check-config", source, "--format", "text"], { stdout: "pipe", stderr: "pipe" });
  expect(await new Response(text.stdout).text()).toContain("ignored bunfig.toml");
  await file(join(source, "bun.lock"), "not a lock {");
  expect((await checkConfig({ path: source })).targets[0]!.vendored!.ignoredInputs).toEqual(["bun.lock", "bunfig.toml"]);
});

test("vendored symlink rules reject unsupported links and omit in-root dangling hoist links", async () => {
  const directory = await root();
  const cases: [string, (source: string) => Promise<void>, string][] = [
    ["outside node_modules", (source) => link("server.js", join(source, "apps/web/alias.js")), "Source symlinks are not supported outside node_modules: apps/web/alias.js"],
    ["workspace package", (source) => link("../packages/shared", join(source, "node_modules/shared-lib")), "Vendored dependency link targets a path outside node_modules: node_modules/shared-lib -> packages/shared"],
    ["outside root", (source) => link("../../outside/pkg", join(source, "node_modules/escaped")), "Vendored dependency link is not self-contained: node_modules/escaped points outside the input root"],
    ["dangling outside root", (source) => link("../../../../missing", join(source, "node_modules/.pnpm/node_modules/lost")), "not self-contained"],
    ["dangling outside node_modules", (source) => link("../missing-package", join(source, "node_modules/lost")), "Vendored dependency link targets a path outside node_modules: node_modules/lost -> missing-package"],
    ["intermediate leaves root", async (source) => { const name = (await realpath(source)).split("/").at(-1)!; await link(`../../${name}/node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta`, join(source, "node_modules/roundtrip")); }, "Vendored dependency link is not self-contained: node_modules/roundtrip"],
    ["chain leaves root", async (source) => { await link("hop-b", join(source, "node_modules/hop-a")); await link("../../elsewhere", join(source, "node_modules/hop-b")); }, "Vendored dependency link is not self-contained: node_modules/hop-a"],
    ["absolute outside root", (source) => link("/usr/lib", join(source, "node_modules/absolute-outside")), "Vendored dependency link is not self-contained: node_modules/absolute-outside"],
    ["cycle", async (source) => { await link("cycle-b", join(source, "node_modules/cycle-a")); await link("cycle-a", join(source, "node_modules/cycle-b")); }, "Cyclic vendored dependency link"],
    ["omitted target", async (source) => { await file(join(source, store, "dep-beta@2.0.0/node_modules/dep-beta/.env"), "TOKEN=x"); await link("../dep-beta@2.0.0/node_modules/dep-beta/.env", join(source, store, "node_modules/env")); }, "Vendored dependency link targets a path removed by an exclusion or filter: node_modules/.pnpm/node_modules/env"],
    ["bunkoignore target", async (source) => { await writeFile(join(source, ".bunkoignore"), "node_modules/.pnpm/dep-beta@2.0.0\n"); }, "removed by an exclusion or filter: apps/web/.next/node_modules/dep-beta-0123abcd -> node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta"],
  ];
  for (const [name, setup, message] of cases) {
    const source = await fixture(join(directory, name));
    await setup(source);
    await expect(capture(directory, source), name).rejects.toThrow(message);
  }
  // An absolute target inside the root is accepted and stored relative, never verbatim.
  const absolute = await fixture(join(directory, "absolute"));
  await link(join(await realpath(absolute), store, "dep-beta@2.0.0/node_modules/dep-beta"), join(absolute, "node_modules/dep-beta"));
  const { capture: absoluteCapture, destination: absoluteCopy } = await capture(directory, absolute);
  expect(absoluteCapture.entries.get("node_modules/dep-beta")!.target).toBe(`${store}/dep-beta@2.0.0/node_modules/dep-beta`);
  expect((await vendoredDependencies(absoluteCapture, absoluteCopy, "app", amd64, "glibc")).entries.find((entry) => entry.path === "app/node_modules/dep-beta")).toEqual({ type: "symlink", path: "app/node_modules/dep-beta", target: ".pnpm/dep-beta@2.0.0/node_modules/dep-beta" });
  // `<directory link>/../file` follows the link before `..`, as the host does, for relative and absolute targets.
  const physical = await fixture(join(directory, "physical"));
  await link(".pnpm/dep-beta@2.0.0/node_modules/dep-beta", join(physical, "node_modules/dirlink"));
  await file(join(physical, store, "dep-beta@2.0.0/node_modules/marker.js"), "physical");
  await file(join(physical, "node_modules/marker.js"), "lexical");
  await link("dirlink/../marker.js", join(physical, "node_modules/via-relative"));
  await link(`${await realpath(physical)}/node_modules/dirlink/../marker.js`, join(physical, "node_modules/via-absolute"));
  const { capture: physicalCapture } = await capture(directory, physical);
  for (const name of ["via-relative", "via-absolute"]) {
    expect(await readFile(join(physical, "node_modules", name), "utf8")).toBe("physical");
    expect(physicalCapture.entries.get(`node_modules/${name}`)!.target).toBe(`${store}/dep-beta@2.0.0/node_modules/marker.js`);
  }
  // Lexical containment of the spelled target is checked on its own: `..` may not rise above the root even when a deeper directory link would keep it inside physically.
  const spelled = await fixture(join(directory, "spelled"));
  await link(".pnpm/dep-beta@2.0.0/node_modules/dep-beta", join(spelled, "node_modules/deeplink"));
  await link("deeplink/../../../../.pnpm/dep-beta@2.0.0/node_modules/dep-beta", join(spelled, "node_modules/sneaky"));
  expect(await readFile(join(spelled, "node_modules/sneaky/index.js"), "utf8")).toContain("beta");
  await expect(capture(directory, spelled)).rejects.toThrow("Vendored dependency link is not self-contained: node_modules/sneaky points outside the input root");
  // A trailing slash or `.` requires a directory, relative or absolute.
  for (const target of [".pnpm/dep-beta@2.0.0/node_modules/dep-beta/index.js/", ".pnpm/dep-beta@2.0.0/node_modules/dep-beta/index.js/.", "absolute"]) {
    const trailing = await fixture(join(directory, `trailing-${Math.random().toString(36).slice(2)}`));
    await link(target === "absolute" ? `${await realpath(trailing)}/node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta/index.js/` : target, join(trailing, "node_modules/trailing"));
    await expect(capture(directory, trailing)).rejects.toThrow("Vendored dependency link traverses a file as a directory: node_modules/trailing");
  }
  const traversal = await fixture(join(directory, "traversal"));
  await link(".pnpm/dep-alpha@1.0.0/node_modules/dep-alpha/index.js/../index.js", join(traversal, "node_modules/through-file"));
  await expect(capture(directory, traversal)).rejects.toThrow("Vendored dependency link traverses a file as a directory: node_modules/through-file");
  // Only absence makes a link dangling; another failure to inspect the host target is an error.
  if (process.getuid?.() !== 0) {
    const denied = await fixture(join(directory, "denied"));
    // The link's first missing component lives in a readable but unsearchable directory, so lstat fails with EACCES.
    await file(join(denied, ".bunkoignore"), "node_modules/locked/pkg\n");
    await file(join(denied, "node_modules/locked/pkg/index.js"), "");
    await link("locked/pkg", join(denied, "node_modules/denied-link"));
    await chmod(join(denied, "node_modules/locked"), 0o644);
    try { await expect(capture(directory, denied)).rejects.toThrow("EACCES"); }
    finally { await chmod(join(denied, "node_modules/locked"), 0o755); }
  }
  const danglingSource = await fixture(join(directory, "dangling"));
  // Sorted after the dangling hoist link it routes through, and dangling for the same reason.
  await link("../.pnpm/node_modules/dep-untraced", join(danglingSource, "node_modules/@scope/via-dangling"));
  const { capture: captured } = await capture(directory, danglingSource);
  expect(captured.dangling).toEqual([
    { path: "node_modules/.pnpm/node_modules/dep-untraced", target: "node_modules/.pnpm/dep-untraced@1.0.0/node_modules/dep-untraced" },
    { path: "node_modules/@scope/via-dangling", target: "node_modules/.pnpm/dep-untraced@1.0.0/node_modules/dep-untraced" },
  ]);
  expect(captured.entries.has("node_modules/.pnpm/node_modules/dep-untraced")).toBe(false);
});

test("platform filter follows npm os/cpu/libc semantics and rejects remaining foreign binaries", async () => {
  expect(npmListAllows("linux", ["linux"])).toBe(true); expect(npmListAllows("linux", ["darwin"])).toBe(false);
  expect(npmListAllows("linux", ["!win32"])).toBe(true); expect(npmListAllows("linux", ["!linux"])).toBe(false);
  expect(npmListAllows("x64", ["!arm64", "!ia32"])).toBe(true); expect(npmListAllows("x64", "x64")).toBe(true); expect(npmListAllows("x64", ["any"])).toBe(true);
  expect(npmListAllows("x64", ["x64", "!x64"])).toBe(false);
  expect(platformExclusion({ cpu: ["arm64"] }, amd64, "glibc")).toEqual({ reason: "cpu", declared: ["arm64"] });
  expect(platformExclusion({ cpu: ["arm64"] }, arm64, "glibc")).toBeUndefined();
  expect(platformExclusion({ os: ["linux"], libc: ["musl"] }, amd64, "glibc")).toEqual({ reason: "libc", declared: ["musl"] });
  expect(platformExclusion({ os: ["linux"], libc: ["glibc"] }, amd64, "glibc")).toBeUndefined();
  expect(platformExclusion({ os: "!linux" }, amd64, "glibc")).toEqual({ reason: "os", declared: ["!linux"] });

  const directory = await root();
  const prebuilds = await fixture(join(directory, "prebuilds"));
  await pkg(prebuilds, `${store}/dep-addon@1.0.0/node_modules/dep-addon`, { name: "dep-addon", version: "1.0.0" }, { "prebuilds/linux-x64/addon.node": elf(62), "prebuilds/linux-arm64/addon.node": elf(183), "prebuilds/darwin-arm64/addon.node": macho(), "prebuilds/win32-x64/addon.node": pe() });
  await link("prebuilds/linux-arm64/addon.node", join(prebuilds, store, "dep-addon@1.0.0/node_modules/dep-addon/current.node"));
  const { capture: captured, destination } = await capture(directory, prebuilds);
  const planned = await vendoredDependencies(captured, destination, "app", amd64, "glibc");
  const paths = planned.entries.map((entry) => entry.path);
  expect(paths).toContain(`app/${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds/linux-x64/addon.node`);
  for (const foreign of ["linux-arm64", "darwin-arm64", "win32-x64"]) expect(paths).not.toContain(`app/${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds/${foreign}/addon.node`);
  expect(paths).not.toContain(`app/${store}/dep-addon@1.0.0/node_modules/dep-addon/current.node`);
  expect(planned.report.omittedAddons.map((item) => item.reason)).toEqual(["foreign-format", "foreign-architecture", "foreign-format"]);
  expect(planned.report.omittedLinks).toEqual([{ path: `${store}/dep-addon@1.0.0/node_modules/dep-addon/current.node`, target: `${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds/linux-arm64/addon.node`, reason: "omitted-addon" }]);
  expect(planned.native.map((item) => item.path)).toEqual([`app/${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds/linux-x64/addon.node`]);

  // A directory link into a prebuild directory emptied by addon filtering is omitted, not left dangling.
  const dirLink = await fixture(join(directory, "dir-link"));
  await pkg(dirLink, `${store}/dep-addon@1.0.0/node_modules/dep-addon`, { name: "dep-addon", version: "1.0.0" }, { "prebuilds/linux-x64/addon.node": elf(62), "prebuilds/linux-arm64/addon.node": elf(183) });
  await link("prebuilds/linux-arm64", join(dirLink, store, "dep-addon@1.0.0/node_modules/dep-addon/current"));
  const { capture: dirCapture, destination: dirCopy } = await capture(directory, dirLink);
  const dirPlan = await vendoredDependencies(dirCapture, dirCopy, "app", amd64, "glibc");
  expect(dirPlan.entries.map((entry) => entry.path).filter((path) => path.includes("dep-addon@1.0.0/node_modules/dep-addon/") && !path.includes("linux-x64"))).toEqual([`app/${store}/dep-addon@1.0.0/node_modules/dep-addon/package.json`, `app/${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds`]);
  expect(dirPlan.report.omittedLinks).toEqual([{ path: `${store}/dep-addon@1.0.0/node_modules/dep-addon/current`, target: `${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds/linux-arm64`, reason: "omitted-target" }]);

  // Package positions: scoped and nested node_modules packages are filtered and inventoried; manifests elsewhere inside a package are not packages.
  const positions = await fixture(join(directory, "positions"));
  await pkg(positions, `${store}/@scope+dep-scoped@1.0.0/node_modules/@scope/dep-scoped`, { name: "@scope/dep-scoped", version: "1.0.0", os: ["darwin"] });
  await pkg(positions, `${store}/@scope+dep-kept@1.0.0/node_modules/@scope/dep-kept`, { name: "@scope/dep-kept", version: "1.0.0", os: ["linux"] });
  await pkg(positions, `${store}/dep-alpha@1.0.0/node_modules/dep-alpha/node_modules/dep-nested`, { name: "dep-nested", version: "1.0.0", cpu: ["arm64"] });
  await pkg(positions, `${store}/dep-alpha@1.0.0/node_modules/dep-alpha/node_modules/@scope/dep-nested-scoped`, { name: "@scope/dep-nested-scoped", version: "3.0.0" });
  await pkg(positions, `${store}/dep-alpha@1.0.0/node_modules/dep-alpha/test/fixture`, { name: "fixture-not-a-package", version: "0.0.0", os: ["win32"] });
  const { capture: positionCapture, destination: positionCopy } = await capture(directory, positions);
  const positioned = await vendoredDependencies(positionCapture, positionCopy, "app", amd64, "glibc");
  expect(positioned.report.omittedPackages.map((item) => [item.name, item.reason])).toEqual([["@scope/dep-scoped", "os"], ["dep-nested", "cpu"]]);
  expect(positioned.inventory.map((item) => item.name)).toEqual(["@scope/dep-kept", "dep-alpha", "@scope/dep-nested-scoped", "dep-beta"]);
  expect(positioned.entries.map((entry) => entry.path)).toContain(`app/${store}/dep-alpha@1.0.0/node_modules/dep-alpha/test/fixture/package.json`);
  const linkedManifest = await fixture(join(directory, "linked-manifest"));
  await link("../../../dep-beta@2.0.0/node_modules/dep-beta/package.json", join(linkedManifest, store, "dep-linked@1.0.0/node_modules/dep-linked/package.json"));
  await expect(capture(directory, linkedManifest)).rejects.toThrow(`Symlinked package.json at a vendored package position: ${store}/dep-linked@1.0.0/node_modules/dep-linked/package.json`);
  // The manifest rule runs before dangling links are dropped, and a directory cannot stand in for the manifest.
  const danglingManifest = await fixture(join(directory, "dangling-manifest"));
  await file(join(danglingManifest, store, "dep-gone@1.0.0/node_modules/dep-gone/index.js"), "");
  await link("../../../dep-absent@1.0.0/node_modules/dep-absent/package.json", join(danglingManifest, store, "dep-gone@1.0.0/node_modules/dep-gone/package.json"));
  await expect(capture(directory, danglingManifest)).rejects.toThrow(`Symlinked package.json at a vendored package position: ${store}/dep-gone@1.0.0/node_modules/dep-gone/package.json`);
  const directoryManifest = await fixture(join(directory, "directory-manifest"));
  await file(join(directoryManifest, store, "dep-odd@1.0.0/node_modules/dep-odd/package.json/index.json"), "{}");
  await expect(capture(directory, directoryManifest)).rejects.toThrow(`A directory occupies package.json at a vendored package position: ${store}/dep-odd@1.0.0/node_modules/dep-odd/package.json`);
  // Platform fields are validated once and the validated declaration is the constraint evidence.
  const malformedField = await fixture(join(directory, "malformed-field"));
  await pkg(malformedField, `${store}/dep-odd@1.0.0/node_modules/dep-odd`, { name: "dep-odd", version: "1.0.0", cpu: 42 });
  const { capture: fieldCapture, destination: fieldCopy } = await capture(directory, malformedField);
  await expect(vendoredDependencies(fieldCapture, fieldCopy, "app", amd64, "glibc")).rejects.toThrow(`Invalid cpu in vendored package ${store}/dep-odd@1.0.0/node_modules/dep-odd/package.json: expected a string or an array of strings`);
  const emptyField = await fixture(join(directory, "empty-field"));
  await pkg(emptyField, "node_modules/dep-host", { name: "dep-host", version: "1.0.0", optionalDependencies: { "dep-host-any": "1.0.0" } });
  await pkg(emptyField, "node_modules/dep-host-any", { name: "dep-host-any", version: "1.0.0", cpu: [] });
  const { capture: emptyCapture, destination: emptyCopy } = await capture(directory, emptyField);
  await expect(vendoredDependencies(emptyCapture, emptyCopy, "app", amd64, "glibc", ["dep-host"])).rejects.toThrow("nativeRequired package dep-host at node_modules/dep-host resolves no platform-constrained optional dependency");
  // First-party files from the host build get the same foreign-binary check, and fail rather than being omitted.
  const helper = await fixture(join(directory, "helper"));
  await file(join(helper, "apps/web/bin/helper"), macho());
  await file(join(helper, "apps/web/bin/native-tool"), elf(62));
  const { capture: helperCapture, destination: helperCopy } = await capture(directory, helper);
  await expect(vendoredDependencies(helperCapture, helperCopy, "app", amd64, "glibc")).rejects.toThrow("Foreign-platform binary in the vendored application input: apps/web/bin/helper (Mach-O)");
  await rm(join(helper, "apps/web/bin/helper"));
  const { capture: toolCapture, destination: toolCopy } = await capture(directory, helper);
  await expect(vendoredDependencies(toolCapture, toolCopy, "app", amd64, "glibc")).resolves.toBeDefined();
  await expect(vendoredDependencies(toolCapture, toolCopy, "app", arm64, "glibc")).rejects.toThrow("Foreign-platform binary in the vendored application input: apps/web/bin/native-tool (ELF for another architecture or system)");
  // `node_modules/@scope` is a scope container: a scoped package literally named package.json is valid, also behind a pnpm link.
  const scopedName = await fixture(join(directory, "scoped-name"));
  await pkg(scopedName, `${store}/@scope+package.json@1.0.0/node_modules/@scope/package.json`, { name: "@scope/package.json", version: "1.0.0", cpu: ["x64"] });
  await link("../.pnpm/@scope+package.json@1.0.0/node_modules/@scope/package.json", join(scopedName, "node_modules/@scope/package.json"));
  const { capture: scopedCapture, destination: scopedCopy } = await capture(directory, scopedName);
  const scopedPlan = await vendoredDependencies(scopedCapture, scopedCopy, "app", arm64, "glibc");
  expect(scopedPlan.report.omittedPackages.map((item) => [item.path, item.name, item.reason])).toEqual([[`${store}/@scope+package.json@1.0.0/node_modules/@scope/package.json`, "@scope/package.json", "cpu"]]);
  expect(scopedPlan.report.omittedLinks).toEqual([{ path: "node_modules/@scope/package.json", target: `${store}/@scope+package.json@1.0.0/node_modules/@scope/package.json`, reason: "omitted-package" }]);
  expect((await vendoredDependencies(scopedCapture, scopedCopy, "app", amd64, "glibc")).inventory.map((item) => item.name)).toContain("@scope/package.json");
  const malformed = await fixture(join(directory, "malformed"));
  await file(join(malformed, store, "dep-broken@1.0.0/node_modules/dep-broken/package.json"), "{ not json");
  const { capture: brokenCapture, destination: brokenCopy } = await capture(directory, malformed);
  await expect(vendoredDependencies(brokenCapture, brokenCopy, "app", amd64, "glibc")).rejects.toThrow(`Invalid package.json at a vendored package position: ${store}/dep-broken@1.0.0/node_modules/dep-broken/package.json`);

  // A named package.json inside a prebuild directory does not start a separate addon owner.
  const prebuildManifest = await fixture(join(directory, "prebuild-manifest"));
  await pkg(prebuildManifest, `${store}/dep-addon@1.0.0/node_modules/dep-addon`, { name: "dep-addon", version: "1.0.0" }, { "prebuilds/linux-x64/addon.node": elf(62), "prebuilds/linux-arm64/addon.node": elf(183), "prebuilds/linux-arm64/package.json": JSON.stringify({ name: "dep-addon-linux-arm64" }) });
  const { capture: prebuildCapture, destination: prebuildCopy } = await capture(directory, prebuildManifest);
  expect((await vendoredDependencies(prebuildCapture, prebuildCopy, "app", amd64, "glibc")).report.omittedAddons).toEqual([{ path: `${store}/dep-addon@1.0.0/node_modules/dep-addon/prebuilds/linux-arm64/addon.node`, reason: "foreign-architecture" }]);
  // Platform fields of an unnamed manifest at a package position are validated too.
  const unnamed = await fixture(join(directory, "unnamed"));
  await pkg(unnamed, "node_modules/dep-unnamed", { cpu: 42 });
  const { capture: unnamedCapture, destination: unnamedCopy } = await capture(directory, unnamed);
  await expect(vendoredDependencies(unnamedCapture, unnamedCopy, "app", amd64, "glibc")).rejects.toThrow("Invalid cpu in vendored package node_modules/dep-unnamed/package.json");
  // Omission matches whole path segments: omitting node_modules/dep-foo keeps node_modules/dep-foobar.
  const boundary = await fixture(join(directory, "boundary"));
  await pkg(boundary, "node_modules/dep-foo", { name: "dep-foo", version: "1.0.0", os: ["darwin"] }, { "index.js": "" });
  await pkg(boundary, "node_modules/dep-foobar", { name: "dep-foobar", version: "1.0.0" }, { "index.js": "" });
  const { capture: boundaryCapture, destination: boundaryCopy } = await capture(directory, boundary);
  const bounded = await vendoredDependencies(boundaryCapture, boundaryCopy, "app", amd64, "glibc");
  expect(bounded.report.omittedPackages.map((item) => item.path)).toEqual(["node_modules/dep-foo"]);
  expect(bounded.entries.map((entry) => entry.path).filter((path) => path.includes("dep-foo"))).toEqual(["app/node_modules/dep-foobar", "app/node_modules/dep-foobar/index.js", "app/node_modules/dep-foobar/package.json"]);

  // An addon link counts for the package owning the link, classified by its target in another package.
  for (const [arch, expected] of [["linux-arm64", "fails"], ["linux-x64", "passes"]] as const) {
    const linked = await fixture(join(directory, `addon-link-${arch}`));
    await pkg(linked, `${store}/dep-b@1.0.0/node_modules/dep-b`, { name: "dep-b", version: "1.0.0" }, { "prebuilds/linux-x64/addon.node": elf(62), "prebuilds/linux-arm64/addon.node": elf(183) });
    await pkg(linked, `${store}/dep-a@1.0.0/node_modules/dep-a`, { name: "dep-a", version: "1.0.0" }, { "index.js": "module.exports = require('./binding.node');" });
    await link(`../../../dep-b@1.0.0/node_modules/dep-b/prebuilds/${arch}/addon.node`, join(linked, store, "dep-a@1.0.0/node_modules/dep-a/binding.node"));
    const { capture: linkedAddon, destination: linkedAddonCopy } = await capture(directory, linked);
    const planned = vendoredDependencies(linkedAddon, linkedAddonCopy, "app", amd64, "glibc");
    if (expected === "fails") await expect(planned).rejects.toThrow(`Native addon package has no linux/amd64 build: ${store}/dep-a@1.0.0/node_modules/dep-a (omitted ${store}/dep-a@1.0.0/node_modules/dep-a/binding.node)`);
    else expect((await planned).entries).toContainEqual({ type: "symlink", path: `app/${store}/dep-a@1.0.0/node_modules/dep-a/binding.node`, target: "../../../dep-b@1.0.0/node_modules/dep-b/prebuilds/linux-x64/addon.node" });
  }

  // Links are classified by the link's name: a valid target addon behind a non-.node file name counts, so a
  // package with one usable link and one link to another package's foreign prebuild passes.
  const mixed = await fixture(join(directory, "addon-link-mixed"));
  await pkg(mixed, `${store}/dep-b@1.0.0/node_modules/dep-b`, { name: "dep-b", version: "1.0.0" }, { "prebuilds/linux-x64/addon.node": elf(62), "prebuilds/linux-arm64/addon.node": elf(183) });
  await pkg(mixed, `${store}/dep-c@1.0.0/node_modules/dep-c`, { name: "dep-c", version: "1.0.0" }, { "lib/binding.so": elf(62) });
  await link("lib/binding.so", join(mixed, store, "dep-c@1.0.0/node_modules/dep-c/linux.node"));
  await link("../../../dep-b@1.0.0/node_modules/dep-b/prebuilds/linux-arm64/addon.node", join(mixed, store, "dep-c@1.0.0/node_modules/dep-c/arm64.node"));
  const { capture: mixedCapture, destination: mixedCopy } = await capture(directory, mixed);
  const mixedPlan = await vendoredDependencies(mixedCapture, mixedCopy, "app", amd64, "glibc");
  expect(mixedPlan.entries).toContainEqual({ type: "symlink", path: `app/${store}/dep-c@1.0.0/node_modules/dep-c/linux.node`, target: "lib/binding.so" });
  expect(mixedPlan.report.omittedLinks).toContainEqual({ path: `${store}/dep-c@1.0.0/node_modules/dep-c/arm64.node`, target: `${store}/dep-b@1.0.0/node_modules/dep-b/prebuilds/linux-arm64/addon.node`, reason: "omitted-addon" });

  const cases: [string, Record<string, string | Buffer>, string][] = [
    ["only foreign addons", { "darwin.node": macho(), "arm.node": elf(183) }, "Native addon package has no linux/amd64 build"],
    ["mach-o tool", { "bin/tool": macho() }, "Foreign-platform binary in vendored dependencies: node_modules/.pnpm/dep-bad@1.0.0/node_modules/dep-bad/bin/tool (Mach-O)"],
    ["pe tool", { "bin/tool.exe": pe() }, "(Windows PE)"],
    ["foreign elf tool", { "bin/tool": elf(183) }, "(ELF for another architecture or system)"],
  ];
  for (const [name, files, message] of cases) {
    const source = await fixture(join(directory, name));
    await pkg(source, `${store}/dep-bad@1.0.0/node_modules/dep-bad`, { name: "dep-bad", version: "1.0.0" }, files);
    const { capture: bad, destination: copy } = await capture(directory, source);
    await expect(vendoredDependencies(bad, copy, "app", amd64, "glibc"), name).rejects.toThrow(message);
  }
  // Structural recognition: a PE header far into the file, and a fat Mach-O with many architectures.
  const far = Buffer.alloc(17 * 1024 * 1024 + 8); far.write("MZ"); far.writeUInt32LE(17 * 1024 * 1024, 0x3c); far.write("PE\0\0", 17 * 1024 * 1024, "latin1");
  await file(join(directory, "far.exe"), far);
  expect(await binaryFormat(join(directory, "far.exe"))).toBe("pe");
  const truncated = Buffer.alloc(128); truncated.write("MZ"); truncated.writeUInt32LE(4096, 0x3c);
  await file(join(directory, "mz.txt"), truncated);
  expect(await binaryFormat(join(directory, "mz.txt"))).toBeUndefined();
  const count = 24, fat = Buffer.alloc(8 + count * 20 + count * 16);
  fat.writeUInt32BE(0xcafebabe, 0); fat.writeUInt32BE(count, 4);
  for (let index = 0; index < count; index++) { fat.writeUInt32BE(8 + count * 20 + index * 16, 8 + index * 20 + 8); fat.writeUInt32BE(16, 8 + index * 20 + 12); }
  await file(join(directory, "fat"), fat);
  expect(await binaryFormat(join(directory, "fat"))).toBe("mach-o");
  // A table beyond the validation bound that still fits the file is rejected, not treated as data.
  const huge = Buffer.alloc(8 + 5000 * 20); huge.writeUInt32BE(0xcafebabe, 0); huge.writeUInt32BE(5000, 4);
  await file(join(directory, "huge"), huge);
  expect(await binaryFormat(join(directory, "huge"))).toBe("fat-unsupported");
  const fatSource = await fixture(join(directory, "fat-source"));
  await file(join(fatSource, store, "dep-beta@2.0.0/node_modules/dep-beta/lib/universal"), huge);
  const { capture: fatCapture, destination: fatCopy } = await capture(directory, fatSource);
  await expect(vendoredDependencies(fatCapture, fatCopy, "app", amd64, "glibc")).rejects.toThrow("Unsupported binary in vendored dependencies: node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta/lib/universal (fat Mach-O header with more than 4096 architectures)");
  // A Java class file shares the fat Mach-O magic but is not a binary for any platform.
  const java = await fixture(join(directory, "java"));
  await pkg(java, `${store}/dep-java@1.0.0/node_modules/dep-java`, { name: "dep-java", version: "1.0.0" }, { "Main.class": Buffer.from([0xca, 0xfe, 0xba, 0xbe, 0, 0, 0, 52, 0, 0]) });
  const { capture: javaCapture, destination: javaCopy } = await capture(directory, java);
  await expect(vendoredDependencies(javaCapture, javaCopy, "app", amd64, "glibc")).resolves.toBeDefined();
});

/** Throwaway keys generated at test time; nothing here is real key material. */
function keys() {
  const rsa = generateKeyPairSync("rsa", { modulusLength: 1024 }), ec = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const pkcs8 = rsa.privateKey.export({ type: "pkcs8", format: "pem" }) as string;
  return {
    pkcs8, pkcs1: rsa.privateKey.export({ type: "pkcs1", format: "pem" }) as string, sec1: ec.privateKey.export({ type: "sec1", format: "pem" }) as string,
    encrypted: rsa.privateKey.export({ type: "pkcs8", format: "pem", cipher: "aes-256-cbc", passphrase: "fixture" }) as string,
    legacy: rsa.privateKey.export({ type: "pkcs1", format: "pem", cipher: "aes-256-cbc", passphrase: "fixture" }) as string,
    openssh: `-----BEGIN OPENSSH PRIVATE KEY-----\n${Buffer.concat([Buffer.from("openssh-key-v1\0", "latin1"), randomBytes(96)]).toString("base64").replace(/.{70}/g, "$&\n")}\n-----END OPENSSH PRIVATE KEY-----\n`,
    json: JSON.stringify({ type: "service_account", private_key: pkcs8 }),
  };
}

test("dependency secret scan fails complete key blocks and passes marker literals", async () => {
  const directory = await root(), generated = keys();
  expect(generated.legacy).toContain("Proc-Type: 4,ENCRYPTED");
  const check = async (name: string, content: string | Buffer) => { const path = join(directory, name); await writeFile(path, content); return assertNoDependencyPrivateKey(path, name); };
  const passing: [string, string | Buffer][] = [
    ["literal.js", "const marker = '-----BEGIN PRIVATE KEY-----';\nif (text.startsWith(marker)) parse(text);\n"],
    ["mismatch.md", "Example:\n-----BEGIN RSA PRIVATE KEY-----\nKh9NV...\n-----END DSA PRIVATE KEY-----\n"],
    ["blob.bin", Buffer.concat([randomBytes(4096), Buffer.from("-----BEGIN PRIVATE KEY-----\0\xff-----END PRIVATE KEY-----", "latin1"), randomBytes(4096)])],
    ["template.js", "const pem = `-----BEGIN PRIVATE KEY-----\n${base64}\n-----END PRIVATE KEY-----`;\n"],
  ];
  for (const [name, content] of passing) await expect(check(name, content), name).resolves.toBeUndefined();
  for (const [name, content] of Object.entries(generated)) await expect(check(`${name}.txt`, content), name).rejects.toThrow(`Private key in vendored dependency input: ${name}.txt`);
  // Keys split across stream chunks, padded with whitespace beyond any window, in CRLF or escaped form.
  await expect(check("large.js", `${"x".repeat(64 * 1024 - 10)}${generated.sec1}`)).rejects.toThrow("Private key");
  await expect(check("end-split.js", `${"x".repeat(64 * 1024 - generated.sec1.length + 12)}${generated.sec1}`)).rejects.toThrow("Private key");
  const [begin, ...rest] = generated.pkcs8.split("\n");
  await expect(check("padded.txt", `${begin}\n${" \n".repeat(80 * 1024)}${rest.join("\n")}`)).rejects.toThrow("Private key");
  await expect(check("crlf.txt", generated.pkcs8.replace(/\n/g, "\r\n"))).rejects.toThrow("Private key");
  await expect(check("escaped.json", JSON.stringify({ key: generated.pkcs8.replace(/\n/g, "\r\n") }))).rejects.toThrow("Private key");
  await expect(check("restart.js", `"-----BEGIN PRIVATE KEY-----" + marker;\n${generated.pkcs8}`)).rejects.toThrow("Private key");
  // A real BEGIN inside a longer run of hyphens, both with and without an open candidate, at every chunk split.
  // Markers sharing delimiter hyphens: END then BEGIN, and BEGIN then BEGIN, with no separator.
  const shared = [`-----BEGIN PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY${generated.pkcs8}`, `-----BEGIN RSA PRIVATE KEY${generated.pkcs8}`, `-----BEGIN EC PRIVATE KEY-----\nAAAA\n-----END PRIVATE KEY${generated.sec1}`];
  for (const text of [...shared, `"-----BEGIN PRIVATE KEY-----";\n-${generated.pkcs8}`, `"-----BEGIN PRIVATE KEY-----";\n---------${generated.sec1}`, `----${generated.pkcs8}`, `-----BEGIN RSA PRIVATE KEY----- -----END PRIVATE KEY-----\n--${generated.pkcs8}`]) {
    await expect(check("hyphens.js", text)).rejects.toThrow("Private key");
    for (const size of [1, 2, 3, 5, 6, 11, 64]) {
      const scanner = new PrivateKeyScanner(); let found = false;
      for (let offset = 0; offset < text.length; offset += size) found ||= scanner.write(text.slice(offset, offset + size));
      expect(found || scanner.write("", true)).toBe(true);
    }
  }
  // A complete block too large to validate fails conservatively; the same body without an END marker does not.
  await expect(check("oversized.txt", `-----BEGIN PRIVATE KEY-----\n${"A".repeat(70 * 1024)}\n-----END PRIVATE KEY-----\n`)).rejects.toThrow("Private key");
  await expect(check("unterminated.txt", `-----BEGIN PRIVATE KEY-----\n${"A".repeat(70 * 1024)}\n`)).resolves.toBeUndefined();
  for (const size of [1, 7, 64]) {
    const scanner = new PrivateKeyScanner(); let found = false;
    const text = JSON.stringify({ key: generated.legacy });
    for (let offset = 0; offset < text.length; offset += size) found ||= scanner.write(text.slice(offset, offset + size));
    expect(found || scanner.write("", true)).toBe(true);
  }

  const source = await fixture(join(directory, "tree"));
  await file(join(source, store, "dep-beta@2.0.0/node_modules/dep-beta/pem.js"), passing[0]![1]);
  await expect(capture(directory, source)).resolves.toBeDefined();
  await file(join(source, store, "dep-beta@2.0.0/node_modules/dep-beta/fixtures/key.json"), generated.json);
  await expect(capture(directory, source)).rejects.toThrow("Private key in vendored dependency input: node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta/fixtures/key.json");
  const firstParty = await fixture(join(directory, "first-party"));
  await file(join(firstParty, "apps/web/pem.js"), passing[0]![1]);
  await expect(capture(directory, firstParty)).rejects.toThrow("Private-key marker in source input: apps/web/pem.js");
});

test("capture bounds count entries and file bytes", async () => {
  const budget = new CaptureBudget({ entries: 3, bytes: 10 });
  budget.add(4); budget.add(); budget.add(6);
  expect(() => budget.add()).toThrow("Vendored snapshot exceeds 3 entries");
  expect(() => new CaptureBudget({ entries: 10, bytes: 10 }).add(11)).toThrow("Vendored snapshot exceeds 10 bytes of file content");
  const directory = await root(), source = await fixture(directory);
  await expect(capture(directory, source, { entries: 5, bytes: 1024 * 1024 })).rejects.toThrow("Vendored snapshot exceeds 5 entries");
  await expect(capture(directory, source, { entries: 1000, bytes: 16 })).rejects.toThrow("bytes of file content");
});

test("vendored configuration rejects unsupported combinations and leaves install unchanged", async () => {
  const directory = await root(), source = await fixture(directory);
  const configured = async (bunko: Record<string, unknown>) => {
    const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
    manifest.bunko = { mode: "source", depsSource: "vendored", entrypoint: "apps/web/server.js", ...bunko }; await writeFile(join(source, "package.json"), JSON.stringify(manifest));
  };
  expect((await loadProject({ path: source })).depsSource).toBe("vendored");
  expect((await loadProject({ path: source })).external).toEqual([]);
  await expect(loadProject({ path: source, mode: "bundle" })).rejects.toThrow("depsSource vendored requires mode source");
  await expect(loadProject({ path: source, mode: "compile" })).rejects.toThrow("depsSource vendored requires mode source");
  await expect(loadProject({ path: source, depsStrategy: "closure" })).rejects.toThrow("depsSource vendored requires deps.strategy production without sharedDeps");
  await expect(loadProject({ path: source, sharedDeps: true })).rejects.toThrow("without sharedDeps");
  await expect(loadProject({ path: source, externalDeps: { "linux/amd64": "layout:/tmp/deps" } })).rejects.toThrow("cannot use prepared dependency artifacts");
  await expect(loadProject({ path: source, externalDepsByTarget: { [source]: { "linux/amd64": "layout:/tmp/deps" } } })).rejects.toThrow("cannot use prepared dependency artifacts");
  await expect(loadProject({ path: source, supplyChainPolicy: "ci" })).rejects.toThrow("--supply-chain-policy ci requires lock-verified dependencies");
  await expect(loadProject({ path: source, depsSource: "copied" })).rejects.toThrow("depsSource must be install or vendored");
  await configured({ deps: { allowIgnoredScripts: ["dep-alpha"] } });
  await expect(loadProject({ path: source })).rejects.toThrow("remove deps.allowIgnoredScripts");
  await configured({ deps: { acknowledgedImports: [{ package: "dep-alpha", name: "dep-beta" }] } });
  await expect(loadProject({ path: source })).rejects.toThrow("performs no undeclared-import analysis");
  await configured({ nativeRequired: ["not a name"] });
  await expect(loadProject({ path: source })).rejects.toThrow("nativeRequired requires exact package names");
  await configured({});
  await expect(closureReport({ path: source })).rejects.toThrow("why and closure-info describe an installed dependency closure");
  // The default install policy keeps its validation: catalog specifiers still require a workspace.
  await expect(loadProject({ path: source, depsSource: "install" })).rejects.toThrow("Catalogs require a workspace");
  const plain = join(directory, "plain"); await file(join(plain, "package.json"), JSON.stringify({ name: "plain", module: "index.ts", bunko: { nativeRequired: ["dep-native"] } })); await file(join(plain, "index.ts"), "");
  await expect(loadProject({ path: plain })).rejects.toThrow("nativeRequired requires depsSource vendored");
  await file(join(plain, "package.json"), JSON.stringify({ name: "plain", module: "index.ts", bunko: { nativeRequired: [] } }));
  await expect(loadProject({ path: plain })).rejects.toThrow("nativeRequired requires depsSource vendored");
  const workspace = await workspaceFixture(join(directory, "workspace"));
  const { configurationPlan } = await import("../packages/bunko/configuration-plan.ts");
  await expect(configurationPlan({ path: join(workspace.source, "services/api"), depsSource: "vendored", mode: "source" })).rejects.toThrow("depsSource vendored requires a standalone (non-workspace) target");
  // A workspace member can never be vendored, so a workspace root's defaults reject both keys.
  const rootManifest = JSON.parse(await readFile(join(workspace.source, "package.json"), "utf8"));
  for (const defaults of [{ depsSource: "vendored" }, { depsSource: "install" }, { nativeRequired: [] }, { nativeRequired: ["dep-native"] }]) {
    await writeFile(join(workspace.source, "package.json"), JSON.stringify({ ...rootManifest, bunko: { defaults } }));
    await expect(configurationPlan({ path: join(workspace.source, "services/api") })).rejects.toThrow(`bunko.defaults.${Object.keys(defaults)[0]} is not supported: depsSource vendored and nativeRequired apply only to standalone (non-workspace) targets`);
  }
});

test("CLI accepts --deps-source for build commands and diagnostics only", async () => {
  const { cli } = await import("./helpers.ts");
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8")); delete manifest.bunko.depsSource; await writeFile(join(source, "package.json"), JSON.stringify(manifest));
  const built = await cli(["build", source, "--deps-source", "vendored", "--push=false", "--oci-layout", join(directory, "out"), "--base-layout", base, "--git-metadata=false"]);
  expect(built.stderr).toContain("Omitted 1 dangling dependency link");
  expect(built.exit).toBe(0);
  const child = Bun.spawn([process.execPath, "packages/bunko/cli.ts", "check-config", source, "--deps-source", "vendored", "--format", "json"], { stdout: "pipe", stderr: "pipe" });
  expect(JSON.parse(await new Response(child.stdout).text()).targets[0].depsSource).toBe("vendored");
  const rejected = await cli(["why", "dep-alpha", source, "--deps-source", "vendored"]);
  expect(rejected.exit).not.toBe(0); expect(rejected.stderr).toContain("--deps-source is not supported by why");
});

test("every command that loads a vendored target rejects unsupported combinations", async () => {
  const { cli } = await import("./helpers.ts");
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const manifests = join(directory, "deploy.yaml"); await writeFile(manifests, `apiVersion: v1\nkind: Pod\nmetadata:\n  name: app\nspec:\n  containers:\n    - name: app\n      image: bunko://${source}\n`);
  const kubectl = join(directory, "kubectl"); await writeFile(kubectl, "#!/bin/sh\ncat >/dev/null\necho '{}'\n", { mode: 0o755 });
  const message = "depsSource vendored requires deps.strategy production without sharedDeps";
  for (const args of [
    ["resolve", "-f", manifests, "--deps-strategy", "closure", "--context", directory, "--repo", "127.0.0.1:9/vendored-app", "--base-layout", base],
    ["apply", "-f", manifests, "--deps-strategy", "closure", "--kubectl-path", kubectl, "--context", directory, "--repo", "127.0.0.1:9/vendored-app", "--base-layout", base],
  ]) {
    const result = await cli(args);
    expect(result.exit).not.toBe(0); expect(result.stderr).toContain(message); expect(result.stdout).toBe("");
  }
  const doctor = Bun.spawn([process.execPath, "packages/bunko/cli.ts", "doctor", source, "--deps-strategy", "closure", "--format", "json"], { stdout: "pipe", stderr: "pipe" });
  const [doctorOut, doctorErr, doctorExit] = await Promise.all([new Response(doctor.stdout).text(), new Response(doctor.stderr).text(), doctor.exited]);
  expect(doctorExit).not.toBe(0); expect(doctorOut + doctorErr).toContain(message);
  for (const args of [["why", "dep-alpha", source], ["closure-info", source]]) {
    const result = await cli(args);
    expect(result.exit).not.toBe(0); expect(result.stderr).toContain("why and closure-info describe an installed dependency closure");
  }
});

test("vendored builds consume no install-only inputs and reject an explicit install cache", async () => {
  const { cli } = await import("./helpers.ts");
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  // A CA bundle inside the source root would be an excluded install input; vendored builds never read it.
  await file(join(source, "certs/extra.pem"), "not a certificate\n");
  const saved = { NODE_EXTRA_CA_CERTS: process.env.NODE_EXTRA_CA_CERTS, SSL_CERT_FILE: process.env.SSL_CERT_FILE };
  process.env.NODE_EXTRA_CA_CERTS = join(source, "certs/extra.pem"); process.env.SSL_CERT_FILE = join(source, "certs/extra.pem");
  let result: Awaited<ReturnType<typeof build>>;
  try { result = await build(options(source, base, directory, "out")); }
  finally { for (const [key, value] of Object.entries(saved)) if (value === undefined) delete process.env[key]; else process.env[key] = value; }
  // The file is ordinary application source, not an excluded install trust input.
  expect((await inspectTar(new BlobStore(result.layout!).path(layer(result, "app")!.descriptor.digest))).map((entry) => entry.name)).toContain("app/certs/extra.pem");
  const cached = await cli(["build", source, "--install-cache", join(directory, "install-cache"), "--push=false", "--oci-layout", join(directory, "cached"), "--base-layout", base]);
  expect(cached.exit).not.toBe(0); expect(cached.stderr).toContain("depsSource vendored installs nothing; remove --install-cache");
});

test("the root bunfig.toml is not captured, so install credentials reach neither layer", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  const token = "synthetic-registry-token-0f1e2d3c";
  await file(join(source, "bunfig.toml"), `[install]\nregistry = { url = "https://registry.example.test/", token = "${token}" }\n`);
  const result = await build(options(source, base, directory, "image"));
  const blobs = new BlobStore(result.layout!);
  for (const kind of ["deps", "app"]) {
    const listing = await command(["python3", "-c", "import sys,tarfile\nwith tarfile.open(sys.argv[1]) as t:\n for m in t.getmembers():\n  f=t.extractfile(m) if m.isfile() else None\n  print(m.name, (sys.argv[2].encode() in f.read()) if f else False)", blobs.path(layer(result, kind)!.descriptor.digest), token]);
    expect(listing).not.toContain("bunfig.toml");
    expect(listing).not.toContain(" True");
  }
});

test("the capture budget is enforced from the lstat size before a file is copied", async () => {
  const directory = await root(), source = await fixture(directory);
  await file(join(source, store, "dep-beta@2.0.0/node_modules/dep-beta/large.bin"), Buffer.alloc(1024 * 1024));
  const result = new VendoredCapture({ entries: 1000, bytes: 64 * 1024 }), destination = join(directory, "copy");
  await expect(snapshot(await realpath(source), destination, [], undefined, [], ["package.json"], [], true, new Set(), false, result)).rejects.toThrow("bytes of file content");
  expect(await lstat(join(destination, store, "dep-beta@2.0.0/node_modules/dep-beta/large.bin")).then(() => true, () => false)).toBe(false);
});

test("nativeRequired follows Node lookup from the instance directory, so the nearest companion wins", async () => {
  const directory = await root();
  const native = async (name: string, companion: Record<string, unknown>, rootCompanion?: Record<string, unknown>) => {
    const source = await fixture(join(directory, name));
    await pkg(source, "apps/web/node_modules/dep-local-native", { name: "dep-local-native", version: "1.0.0", optionalDependencies: { "dep-local-native-linux-x64": "1.0.0" } });
    await pkg(source, "apps/web/node_modules/dep-local-native-linux-x64", { name: "dep-local-native-linux-x64", version: "1.0.0", ...companion });
    if (rootCompanion) await pkg(source, "node_modules/dep-local-native-linux-x64", { name: "dep-local-native-linux-x64", version: "1.0.0", ...rootCompanion });
    const { capture: captured, destination } = await capture(directory, source);
    return vendoredDependencies(captured, destination, "app", amd64, "glibc", ["dep-local-native"]);
  };
  // The companion sits beside the package below a first-party directory.
  expect((await native("local", { os: ["linux"], cpu: ["x64"] })).report.nativeRequired.instances).toEqual([{ name: "dep-local-native", version: "1.0.0", path: "apps/web/node_modules/dep-local-native", resolved: ["dep-local-native-linux-x64"] }]);
  // A nearer unconstrained package of the same name shadows a constrained root-level one.
  await expect(native("shadowed", {}, { os: ["linux"], cpu: ["x64"] })).rejects.toThrow("nativeRequired package dep-local-native at apps/web/node_modules/dep-local-native resolves no platform-constrained optional dependency");
  // A nearer companion removed by the platform filter does not count; lookup continues outward as Node would in the image.
  expect((await native("filtered", { os: ["linux"], cpu: ["arm64"] }, { os: ["linux"], cpu: ["x64"] })).report.nativeRequired.instances[0]!.resolved).toEqual(["dep-local-native-linux-x64"]);
});

test("a Git-ignored .next selected through bunko.assets keeps its traced dependency links, and patch files are not required", async () => {
  const directory = await root(), base = await baseLayout(join(directory, "base"));
  const source = await fixture(directory, { assets: ["apps/web/.next"] });
  await writeFile(join(source, ".gitignore"), "*.log\n.next\n");
  await file(join(source, "apps/web/.next/BUILD_ID"), "synthetic-build\n");
  // Dependencies inside the selection follow the vendored capture: .bunkoignore and fixed exclusions omit them instead of failing.
  await pkg(source, "apps/web/.next/node_modules/dep-traced", { name: "dep-traced", version: "1.0.0" }, { "index.js": "", "ignored.js": "", ".env": "SYNTHETIC=1\n" });
  const manifest = JSON.parse(await readFile(join(source, "package.json"), "utf8"));
  // An install-only patch file excluded by .bunkoignore would be an "Ignored required input" for an installing target.
  await file(join(source, "patches/dep-alpha.patch"), "synthetic patch\n"); await file(join(source, ".bunkoignore"), "patches\napps/web/.next/node_modules/dep-traced/ignored.js\n");
  manifest.patchedDependencies = { "dep-alpha@1.0.0": "patches/dep-alpha.patch", "dep-beta@2.0.0": "patches/missing.patch" }; await writeFile(join(source, "package.json"), JSON.stringify(manifest));
  const result = await build(options(source, base, directory, "image"));
  expect(await run(result, join(directory, "run"))).toBe("alpha+beta beta shared");
  const names = async (kind: string) => (await command(["python3", "-c", "import sys,tarfile\nprint('\\n'.join(tarfile.open(sys.argv[1]).getnames()))", new BlobStore(result.layout!).path(layer(result, kind)!.descriptor.digest)])).split("\n");
  expect(await names("deps")).toContain("app/apps/web/.next/node_modules/dep-beta-0123abcd");
  expect(await names("deps")).toContain("app/apps/web/.next/node_modules/dep-traced/index.js");
  expect((await names("deps")).filter((name) => /dep-traced\/(ignored\.js|\.env)$/.test(name))).toEqual([]);
  // First-party descendants of the selection stay required, so their exclusions still fail.
  await file(join(source, "apps/web/.next/.env"), "SYNTHETIC=1\n");
  await expect(build(options(source, base, directory, "first-party-env"))).rejects.toThrow("Excluded required source input: apps/web/.next/.env");
  await rm(join(source, "apps/web/.next/.env"));
  expect([...await names("app"), ...result.layers.some((item) => item.kind === "assets") ? await names("assets") : []]).toContain("app/apps/web/.next/BUILD_ID");
  // Without the selection the ignored first-party files are dropped, but the walker still finds .next/node_modules.
  const plain = await fixture(join(directory, "plain"));
  await writeFile(join(plain, ".gitignore"), "*.log\n.next\n");
  await file(join(plain, "apps/web/.next/BUILD_ID"), "synthetic-build\n");
  const unselected = await build(options(plain, base, join(directory, "plain"), "image"));
  const plainNames = (await command(["python3", "-c", "import sys,tarfile\nprint('\\n'.join(tarfile.open(sys.argv[1]).getnames()))", new BlobStore(unselected.layout!).path(layer(unselected, "app")!.descriptor.digest)])).split("\n");
  expect(plainNames).not.toContain("app/apps/web/.next/BUILD_ID");
  expect((await command(["python3", "-c", "import sys,tarfile\nprint('\\n'.join(tarfile.open(sys.argv[1]).getnames()))", new BlobStore(unselected.layout!).path(layer(unselected, "deps")!.descriptor.digest)])).split("\n")).toContain("app/apps/web/.next/node_modules/dep-beta-0123abcd");
  expect(await run(unselected, join(directory, "plain-run"))).toBe("alpha+beta beta shared");
  // Dependencies below the ignored .next resolve through its implicit directories: a root alias into it and a nativeRequired lookup.
  const traced = await fixture(join(directory, "traced"));
  await writeFile(join(traced, ".gitignore"), "*.log\n.next\n");
  await pkg(traced, "apps/web/.next/node_modules/dep-gamma", { name: "dep-gamma", version: "1.0.0", optionalDependencies: { "dep-gamma-linux-x64": "1.0.0" } });
  await pkg(traced, "apps/web/.next/node_modules/dep-gamma-linux-x64", { name: "dep-gamma-linux-x64", version: "1.0.0", os: ["linux"], cpu: ["x64"] });
  await link("../apps/web/.next/node_modules/dep-gamma", join(traced, "node_modules/dep-gamma"));
  const { capture: tracedCapture, destination: tracedCopy } = await capture(directory, traced);
  expect(tracedCapture.entries.get("node_modules/dep-gamma")!.target).toBe("apps/web/.next/node_modules/dep-gamma");
  const tracedPlan = await vendoredDependencies(tracedCapture, tracedCopy, "app", amd64, "glibc", ["dep-gamma"]);
  expect(tracedPlan.report.nativeRequired.instances).toEqual([{ name: "dep-gamma", version: "1.0.0", path: "apps/web/.next/node_modules/dep-gamma", resolved: ["dep-gamma-linux-x64"] }]);
  expect(tracedCapture.applicationEntries(tracedCopy, "app").map((entry) => entry.path).filter((path) => path.includes(".next"))).toEqual([]);
  // An asset selecting only a traced dependency alias is rejected: the vendored policy already packages it.
  const alias = await fixture(join(directory, "alias"), { assets: ["apps/web/.next/node_modules/dep-beta-0123abcd"] });
  await expect(build(options(alias, base, join(directory, "alias"), "image"))).rejects.toThrow("Asset pattern selects only node_modules paths: apps/web/.next/node_modules/dep-beta-0123abcd");
});

test("dependencies found below an ignored directory take part in case-collision checks through their ancestors", async () => {
  const directory = await root();
  // Paths differing only by case need a case-sensitive filesystem; the default macOS volume is not one.
  await mkdir(join(directory, "probe/Case"), { recursive: true });
  if (await lstat(join(directory, "probe/case")).then(() => true, () => false)) return;
  // Below an ignored .next, `A` and `a` are entered only for node_modules; both become packaged parents.
  const colliding = await fixture(join(directory, "colliding"));
  await writeFile(join(colliding, ".gitignore"), "*.log\n.next\n");
  await pkg(colliding, "apps/web/.next/A/node_modules/dep-upper", { name: "dep-upper", version: "1.0.0" });
  await pkg(colliding, "apps/web/.next/a/nested/node_modules/dep-lower", { name: "dep-lower", version: "1.0.0" });
  await expect(capture(directory, colliding)).rejects.toThrow(/Case-colliding source path: apps\/web\/\.next\/a$/);
  // Ignored first-party directories differing only by case that are never packaged still pass.
  const unpackaged = await fixture(join(directory, "unpackaged"));
  await writeFile(join(unpackaged, ".gitignore"), "*.log\n.next\n");
  await file(join(unpackaged, "apps/web/.next/B/page.js"), "");
  await file(join(unpackaged, "apps/web/.next/b/page.js"), "");
  await expect(capture(directory, unpackaged)).resolves.toBeDefined();
});

test("changing only the ignored root install inputs leaves a clean checkout clean", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base"));
  await file(join(source, "bunfig.toml"), "[install]\n");
  const git = (...args: string[]) => command(["git", "-C", source, "-c", "user.name=bunko-test", "-c", "user.email=bunko-test@example.test", "-c", "commit.gpgsign=false", ...args]);
  await git("init", "-q"); await git("add", "-A"); await git("commit", "-q", "-m", "fixture");
  const labels = async (name: string) => { const result = await build({ ...options(source, base, directory, name), gitMetadata: true }); return (await readJSON<{ config: { Labels: Record<string, string> } }>(result.layout!, result.config)).config.Labels; };
  expect((await labels("clean"))["org.bunko.git.dirty"]).toBe("false");
  await writeFile(join(source, "bun.lock"), "changed lock {"); await writeFile(join(source, "bunfig.toml"), "[install]\nexact = true\n");
  expect((await labels("install-inputs"))["org.bunko.git.dirty"]).toBe("false");
  await writeFile(join(source, "apps/web/server.js"), "console.log('changed');\n");
  expect((await labels("first-party"))["org.bunko.git.dirty"]).toBe("true");
});

test("a staged tree outside the repository takes its Git labels and tag from --git-metadata-from", async () => {
  const directory = await root(), source = await fixture(directory), base = await baseLayout(join(directory, "base")), checkout = join(directory, "checkout");
  await mkdir(join(checkout, "apps"), { recursive: true }); await file(join(checkout, "apps/readme.txt"), "repository\n");
  const git = (...args: string[]) => command(["git", "-C", checkout, "-c", "user.name=bunko-test", "-c", "user.email=bunko-test@example.test", "-c", "commit.gpgsign=false", ...args]);
  await git("init", "-q"); await git("remote", "add", "origin", "https://user:SECRET@git.example/example/service.git"); await git("add", "-A"); await git("commit", "-q", "-m", "fixture");
  const revision = (await new Response(Bun.spawn(["git", "-C", checkout, "rev-parse", "HEAD"], { stdout: "pipe" }).stdout).text()).trim();
  const labels = async (result: BuildResult) => (await readJSON<{ config: { Labels: Record<string, string> } }>(result.layout!, result.config)).config.Labels;
  expect((await labels(await build({ ...options(source, base, directory, "unlabelled"), gitMetadata: true })))["org.opencontainers.image.revision"]).toBeUndefined();
  const result = await build({ ...options(source, base, directory, "labelled"), gitMetadata: true, gitMetadataFrom: join(checkout, "apps"), report: join(directory, "report.json") });
  expect(await labels(result)).toMatchObject({ "org.opencontainers.image.revision": revision, "org.opencontainers.image.source": "https://git.example/example/service", "org.bunko.git.dirty": "false" });
  expect(JSON.stringify(await labels(result))).not.toContain("SECRET");
  await writeFile(join(checkout, "apps/readme.txt"), "changed\n");
  expect((await labels(await build({ ...options(source, base, directory, "dirty"), gitMetadata: true, gitMetadataFrom: checkout })))["org.bunko.git.dirty"]).toBe("true");
  await expect(build({ ...options(source, base, directory, "outside"), gitMetadata: true, gitMetadataFrom: source })).rejects.toThrow("--git-metadata-from must name a directory inside a Git checkout");
  // A link into the checkout is followed before parent directories are searched for the repository.
  await symlink(join(checkout, "apps"), join(directory, "apps-link"));
  expect((await labels(await build({ ...options(source, base, directory, "linked"), gitMetadata: true, gitMetadataFrom: join(directory, "apps-link") })))["org.opencontainers.image.revision"]).toBe(revision);
  await expect(build({ ...options(source, base, directory, "missing"), gitMetadata: true, gitMetadataFrom: join(directory, "absent") })).rejects.toThrow("--git-metadata-from must name an existing directory");
  await expect(build({ ...options(source, base, directory, "disabled"), gitMetadata: false, gitMetadataFrom: checkout })).rejects.toThrow("--git-metadata-from cannot be combined with --git-metadata=false");
  await expect(build({ ...options(source, base, directory, "empty"), gitMetadata: true, gitMetadataFrom: "" })).rejects.toThrow("--git-metadata-from requires a directory");
});

test("Node runtime rejects reachable Bun-only APIs in vendored dependencies", async () => {
  const directory = await root(), source = await fixture(directory, { runtime: { kind: "node", node: "24", nodePath: "/usr/local/bin/node" } });
  const bytes = rebaseRuntime(amd64); bytes.fill(0, 800);
  const base = await rebaseBase(join(directory, "base"), undefined, {}, [{ path: "usr/local/bin/node", type: "file", content: bytes, executable: true }]);
  const ok = await build({ ...options(source, base.directory, directory, "ok"), base: undefined });
  expect(ok.layers.map((item) => item.kind)).toEqual(["deps", "app"]);
  await writeFile(join(source, store, "dep-beta@2.0.0/node_modules/dep-beta/index.js"), "module.exports = Bun.version;");
  await expect(build(options(source, base.directory, directory, "bun-only"))).rejects.toThrow("Bun-only runtime API in app/node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta/index.js");
});

test("Node runtime parses reachable extensionless CommonJS files and leaves reachable assets unparsed", async () => {
  const directory = await root(), source = await fixture(directory, { runtime: { kind: "node", node: "24", nodePath: "/usr/local/bin/node" } });
  const bytes = rebaseRuntime(amd64); bytes.fill(0, 800);
  const base = await rebaseBase(join(directory, "base"), undefined, {}, [{ path: "usr/local/bin/node", type: "file", content: bytes, executable: true }]);
  const beta = join(source, store, "dep-beta@2.0.0/node_modules/dep-beta"), cli = join(source, "apps/web/lib/cli");
  await pkg(source, `${store}/dep-beta@2.0.0/node_modules/dep-beta`, { name: "dep-beta", version: "2.0.0", license: "Apache-2.0", main: "lib/main" }, { "lib/main": 'module.exports = "beta";\n' });
  await file(cli, '#!/usr/bin/env node\nmodule.exports = require("node:path").basename("/cli-ok");\n');
  // Invalid as JavaScript: parsing it would fail the build.
  await file(join(source, "apps/web/logo.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]));
  await writeFile(join(source, "apps/web/server.js"), 'const alpha = require("dep-alpha"); const cli = require("./lib/cli"); const logo = require("./logo.png"); console.log(alpha, cli, logo);\n');
  await build(options(source, base.directory, directory, "ok"));
  await writeFile(cli, '#!/usr/bin/env node\nmodule.exports = Bun.file("/cli").size;\n');
  await expect(build(options(source, base.directory, directory, "cli"))).rejects.toThrow("Bun-only runtime API in app/apps/web/lib/cli");
  await writeFile(cli, 'module.exports = "cli";\n'); await writeFile(join(beta, "lib/main"), 'module.exports = Bun.file("/main").size;\n');
  await expect(build(options(source, base.directory, directory, "main"))).rejects.toThrow("Bun-only runtime API in app/node_modules/.pnpm/dep-beta@2.0.0/node_modules/dep-beta/lib/main");
});
