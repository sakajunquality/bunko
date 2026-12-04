import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { loadProject } from "../packages/bunko/config.ts";
import { build } from "../packages/bunko/build.ts";
import { nodeArguments, nodeBase, nodeMajor, nodePath } from "../packages/bunko/node-runtime.ts";
import { rejectBunRuntime } from "../packages/bunko/node-syntax.ts";
import { rebase } from "../packages/bunko/rebase.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { rebaseBase, rebaseRuntime } from "./rebase-fixture.ts";
import { temporary, inspectTar } from "./helpers.ts";
const dirs: string[] = [];
afterEach(async () => { await Promise.all(dirs.splice(0).map((p) => rm(p, { recursive: true, force: true }))); });
async function fixture(mode: "bundle" | "source" = "bundle", code = 'import { basename } from "node:path"; console.log(basename("/a/node-ok"));') {
  const root = await temporary(); dirs.push(root); const source = join(root, "source"); await mkdir(source);
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "node-fixture", type: "module", module: "index.js", bunko: { mode, runtime: { kind: "node", node: "24", nodePath: "/usr/local/bin/node" } } }));
  await writeFile(join(source, "index.js"), code);
  const bytes = rebaseRuntime({ os: "linux", architecture: "amd64" }); bytes.fill(0, 800);
  const base = await rebaseBase(join(root, "base"), undefined, {}, [{ path: "usr/local/bin/node", type: "file", content: bytes, executable: true }]);
  return { root, source, base };
}
test("Node configuration selects supported bases and separate runtime arguments", async () => {
  expect(nodeMajor(undefined)).toBe("24"); expect(nodeMajor(undefined, "^22.0.0")).toBe("22");
  expect(nodeBase("24", "glibc")).toBe("gcr.io/distroless/nodejs24-debian13"); expect(nodeBase("24", "musl")).toBe("node:24-alpine");
  expect(nodePath("node:24-alpine", undefined, undefined, "musl")).toBe("/usr/local/bin/node");
  expect(() => nodePath("registry.test/custom", undefined, undefined, "glibc")).toThrow("nodePath");
  expect(() => nodePath(undefined, undefined, "relative-node", "glibc")).toThrow("absolute");
  expect(nodeArguments(["--max-old-space-size", "128"])).toEqual(["--max-old-space-size=128"]);
  expect(() => nodeArguments(["--smol"])).toThrow("Node"); expect(() => nodeArguments(["--eval", "secret"])).toThrow("Node");
  const f = await fixture(); await expect(loadProject({ path: f.source, mode: "compile" })).rejects.toThrow("Node runtime");
  await expect(loadProject({ path: f.source, runtimeInject: "release" })).rejects.toThrow("Node runtime");
});
test("Node guards ignore comments, strings and local bindings while rejecting runtime APIs", () => {
  for (const code of ['// Bun.serve()\nconsole.log("bun:sqlite")', 'function f(Bun) { return Bun.value; }', 'const x={Bun:1};', 'type Bun = string;']) expect(() => rejectBunRuntime(code, "fixture.ts")).not.toThrow();
  for (const code of ['Bun.serve({})', 'import {Database} from "bun:sqlite"', 'await import("bun:sqlite")', 'require("bun:sqlite")', 'import.meta.require("x")', 'import /* comment */ .meta.require("x")', 'globalThis["Bun"].serve()', 'B\\u0075n.serve()']) expect(() => rejectBunRuntime(code, "fixture.ts")).toThrow("Bun-only");
  expect(() => rejectBunRuntime('// import "./file.ts"', "app.js", undefined, true)).not.toThrow();
  expect(() => rejectBunRuntime('import "./file.ts"', "app.js", undefined, true)).toThrow("TypeScript");
});
test.each(["bundle", "source"] as const)("Node %s emits a Node entrypoint, environment and SBOM; host Node executes the payload", async (mode) => {
  const f = await fixture(mode), output = join(f.root, "image");
  const result = await build({ path: f.source, baseLayout: f.base.directory, output, localCache: false, gitMetadata: false, sbom: true, provenance: true });
  const store = new BlobStore(output), config = JSON.parse(Buffer.from(await store.read(result.config)).toString()).config;
  expect(config.Entrypoint).toEqual(["/usr/local/bin/node", mode === "bundle" ? "/app/index.mjs" : "/app/index.js"]);
  expect(config.Env).toContain("NODE_ENV=production"); expect(config.Env.some((e: string) => e.startsWith("BUN_RUNTIME_"))).toBe(false);
  expect(config.Labels["org.bunko.runtime.kind"]).toBe("node");
  const app = result.layers.find((l) => l.kind === "app")!, entries = await inspectTar(store.path(app.descriptor.digest));
  const payload = entries.find((e) => e.name === config.Entrypoint[1].slice(1))!; expect(payload.content).toBeTruthy();
  const path = join(f.root, "run.mjs"); await writeFile(path, payload.content!);
  const node = Bun.which("node"); if (!node) throw new Error("Node tests require Node on PATH");
  const child = Bun.spawn([node, path], { stdout: "pipe", stderr: "pipe" }); expect(await new Response(child.stdout).text()).toContain("node-ok"); expect(await child.exited).toBe(0);
  const { spdx } = await import("../packages/bunko/attest.ts"); const sbom = spdx("node-fixture", result.images[0]!, 0, { version: Bun.version, revision: Bun.revision, embedded: false });
  expect(sbom.packages.find((p) => p.name === "node")?.versionInfo).toBe("24"); expect(sbom.packages.some((p) => p.name === "bun")).toBe(false);
  expect(result.buildParameters!.runtime).toMatchObject({ kind: "node", versionVerified: false });
});
test("Node source rejects TypeScript and Bun APIs before contacting a registry", async () => {
  const f = await fixture("source", "Bun.serve({})"); let network = false;
  await expect(build({ path: f.source, base: "registry.test/base", output: join(f.root, "bad"), localCache: false, registry: { fetcher: async () => { network = true; throw new Error("network"); } } })).rejects.toThrow("Bun-only");
  expect(network).toBe(false);
  await writeFile(join(f.source, "index.js"), "console.log(1)"); await writeFile(join(f.source, "unbuilt.ts"), "export const n: number = 1");
  await expect(build({ path: f.source, baseLayout: f.base.directory, output: join(f.root, "bad-ts"), localCache: false })).rejects.toThrow("JavaScript source");
});
test("Node rebase uses identical executable bytes without requiring a Bun revision", async () => {
  const f = await fixture(), output = join(f.root, "image");
  const built = await build({ path: f.source, baseLayout: f.base.directory, output, localCache: false, gitMetadata: false, sbom: true });
  const result = await rebase({ image: `layout:${output}`, oldBase: `layout:${f.base.directory}`, base: `layout:${f.base.directory}`, output: join(f.root, "rebased"), sbom: true });
  expect(result.platforms[0]!.preservedLayers).toEqual(built.layers.map((l) => l.descriptor.digest));
  expect(result.decision).toBe("compatible");
});

test("Node resolves Bun's isolated production dependency tree and rejects Bun APIs in external packages", async () => {
  const f = await fixture(); const { dependencyFixture } = await import("./dependency-fixture.ts"), { runImage } = await import("./run-image.ts");
  const deps = await dependencyFixture(join(f.root, "deps"), true), path = join(deps.source, "package.json");
  const manifest = JSON.parse(await readFile(path, "utf8")); manifest.bunko.runtime = { kind: "node", node: "24", nodePath: "/usr/local/bin/node" }; await writeFile(path, JSON.stringify(manifest));
  const options = { path: deps.source, baseLayout: f.base.directory, installCache: deps.cache, localCache: false, gitMetadata: false };
  const result = await build({ ...options, output: join(f.root, "deps-image") });
  expect(await runImage(result, join(f.root, "unpacked"))).toBe("fixture-msg works");
  await writeFile(join(deps.cache, "fixture-msg@1.0.0@@@1", "index.js"), 'module.exports = Bun.version;');
  await expect(build({ ...options, output: join(f.root, "incompatible") })).rejects.toThrow("Bun-only");
});

test("deep diagnostics surface Node runtime policy and reject Bun APIs offline", async () => {
  const f = await fixture(); const { checkConfig } = await import("../packages/bunko/diagnostics.ts");
  const result = await checkConfig({ path: f.source, deep: true });
  expect(result.targets[0]).toMatchObject({ runtimeKind: "node", nodeVersion: "24", sourceTypeScript: false, runtimePath: "/usr/local/bin/node" });
  await writeFile(join(f.source, "index.js"), 'Bun.serve({})'); await expect(checkConfig({ path: f.source, deep: true })).rejects.toThrow("Bun-only");
});

test("unused Bun test files do not block Node bundles; loaded bare Bun imports and heritage do", async () => {
  const f = await fixture(); await writeFile(join(f.source, "unused.test.ts"), 'import { test } from "bun:test"; test("unused",()=>{});');
  const options = { path: f.source, baseLayout: f.base.directory, localCache: false, gitMetadata: false };
  await build({ ...options, output: join(f.root, "valid") });
  for (const [index, code] of ['import {serve} from "bun";', 'class A extends Bun.X {}'].entries()) {
    await writeFile(join(f.source, "index.js"), code); await expect(build({ ...options, output: join(f.root, `invalid-${index}`) })).rejects.toThrow("Bun-only");
  }
  for (const code of ['typeof Bun !== "undefined"', 'const {Bun: value} = object;', 'class A implements Bun.Type {}']) expect(() => rejectBunRuntime(code, "fixture.ts")).not.toThrow();
  const { moduleLocations } = await import("../packages/bunko/location-diagnostics.ts"); expect(moduleLocations('class A extends f(__dirname) {}', 'fixture.js')).toHaveLength(0);
});
test("Node SBOM rebasing rejects a runtime kind or declared-major mismatch", async () => {
  const f = await fixture(), built = await build({ path: f.source, baseLayout: f.base.directory, output: join(f.root, "image"), localCache: false, gitMetadata: false });
  const { spdx } = await import("../packages/bunko/attest.ts"), { rebaseSpdx } = await import("../packages/bunko/rebase-attest.ts");
  const document = spdx("node-fixture", built.images[0]!, 0);
  expect(() => rebaseSpdx(document, built.manifest, built.manifest, built.images[0]!.platform, 0)).toThrow("Runtime inventory");
  expect(() => rebaseSpdx(document, built.manifest, built.manifest, built.images[0]!.platform, 0, undefined, { kind: "node", version: "22" })).toThrow("Runtime inventory");
  expect(() => rebaseSpdx(document, built.manifest, built.manifest, built.images[0]!.platform, 0, undefined, { kind: "node", version: "24" })).not.toThrow();
});
test("changed bases retain Node runtime bytes and still require a reviewed ABI policy", async () => {
  const f = await fixture(), output = join(f.root, "image"); await build({ path: f.source, baseLayout: f.base.directory, output, localCache: false, gitMetadata: false });
  const bytes = rebaseRuntime({ os: "linux", architecture: "amd64" }); bytes.fill(0, 800);
  const next = await rebaseBase(join(f.root, "next"), undefined, {}, [{ path: "usr/local/bin/node", type: "file", content: bytes, executable: true }, { path: "etc/update", type: "file", content: Buffer.from("new") }]);
  const options = { image: `layout:${output}`, oldBase: `layout:${f.base.directory}`, base: `layout:${next.directory}`, dryRun: true };
  await expect(rebase(options)).rejects.toMatchObject({ decision: "requires-policy" });
  const { rebasePolicyTemplate } = await import("../packages/bunko/rebase-operations.ts"); const policy = join(f.root, "policy.json");
  const template = await rebasePolicyTemplate({ ...options, out: policy }); await writeFile(policy, JSON.stringify({ ...template.policy, reviewed: true }));
  expect((await rebase({ ...options, policy })).decision).toBe("compatible");
  bytes[900] = 1; const changed = await rebaseBase(join(f.root, "changed"), undefined, {}, [{ path: "usr/local/bin/node", type: "file", content: bytes, executable: true }]);
  await expect(rebase({ ...options, base: `layout:${changed.directory}`, policy })).rejects.toMatchObject({ decision: "requires-rebuild", reason: "runtime-changed" });
});


test("Node feature detection permits unreachable Bun branches but still rejects reachable APIs", () => {
  for (const code of [
    'const version = typeof Bun !== "undefined" ? Bun.version : undefined;',
    'if (typeof Bun !== "undefined") { Bun.serve({}); } else console.log("node");',
    'typeof Bun !== "undefined" && Bun.version;',
    'typeof Bun < "u" ? Bun.version : undefined;',
    'typeof Bun === "undefined" || Bun.version;',
  ]) expect(() => rejectBunRuntime(code, "portable.js")).not.toThrow();
  for (const code of ['typeof Bun === "undefined" && Bun.serve({})', 'typeof Bun !== "undefined" ? null : Bun.version', 'if (unknown) Bun.serve({})']) expect(() => rejectBunRuntime(code, "invalid.js")).toThrow("Bun-only");
});

test.each([
  ["core-js minified runtime detection", 'var e = fy("Bun/") ? "BUN" : fy("Deno/") ? "DENO" : fy("Node.js/") ? "NODE" : i.Bun && "string" == typeof Bun.version ? "BUN" : i.Deno && "object" == typeof Deno.version ? "DENO" : "REST";'],
  ["global && guard", "const version = globalThis.Bun && Bun.version;"],
  ["minified typeof global member", 'const f = typeof globalThis.Bun < "u" ? Bun.file(x) : null;'],
  ["typeof global member comparison", 'const f = typeof global.Bun !== "undefined" ? Bun.file(x) : null;'],
  ["if/else on global member", "if (global.Bun) { Bun.write(path, data); } else { writeFileSync(path, data); }"],
  ["negated || guard", "!globalThis.Bun || Bun.version;"],
  ["undefined/null comparisons", "globalThis.Bun !== undefined && Bun.version; global.Bun != null ? Bun.file(x) : void 0;"],
  ["optional chaining on the global member", "const v = globalThis.Bun?.version; globalThis.Bun?.file(x); globalThis.Bun?.file(x) ? Bun.write(x) : 0;"],
  ["grouped optional chain called optionally", '(globalThis.Bun?.file)?.("x");'],
  ["template-literal key", "globalThis[`Bun`] && Bun.version;"],
  ["escaping closure inside a global guard", "const f = globalThis.Bun && (() => Bun.file(x)); let g; if (global.Bun) g = () => Bun.write(x); g?.();"],
  ["webpack global alias", "n.g.Bun && Bun.file(x);"],
  ["computed alias property", 'i["Bun"] ? Bun.file(x) : null;'],
  ["alias if guard", "if (i.Bun) Bun.write(x); else write(x);"],
  ["compound && guard", "globalThis.Bun && ready && Bun.file(x);"],
  ["compound if guard", 'if (globalThis.Bun && typeof Bun.version === "string") Bun.file(x);'],
  ["compound || guard", "!globalThis.Bun || !ready || Bun.file(x);"],
  ["?? and comparison guard", "(globalThis.Bun ?? null) === null || Bun.file(x);"],
  ["compound typeof Bun guard", 'typeof Bun !== "undefined" && ready ? Bun.serve({}) : 0;'],
  ["compound alias && guard", "i.Bun && ready && Bun.file(x); if (i.Bun && ready) Bun.write(x);"],
  ["grouped optional chain forwarded and called optionally", '(0, globalThis.Bun?.file)?.("x"); const v = (0, globalThis.Bun?.version);'],
  ["sequence-tail global && guard", '(0, globalThis.Bun) && Bun.file("x");'],
  ["sequence-tail global if, ! and typeof guards", 'if ((0, global.Bun)) Bun.write(x); !(0, globalThis.Bun) || Bun.version; typeof (0, globalThis.Bun) < "u" ? Bun.file(x) : 0;'],
  ["sequence-tail alias guard", "(0, i.Bun) && Bun.file(x);"],
  ["skipped optional-chain arguments, keys and later links", "globalThis.Bun?.file(Bun.version); globalThis.Bun?.[Bun.version]; (globalThis.Bun?.file)?.(Bun.version); globalThis.Bun?.file(x).then(Bun.write);"],
  ["?? short-circuit", "!globalThis.Bun ?? Bun.file(x);"],
  ["parenthesized typeof Bun", 'typeof (Bun) !== "undefined" && Bun.file(x);'],
  ["parenthesized global member guard", "(globalThis).Bun && Bun.file(x);"],
  ["assignment and decided conditional in a guard test", 'if (x = globalThis.Bun?.version) Bun.file("x"); if (true ? globalThis.Bun?.version : undefined) Bun.file("x"); if (typeof Bun < "u" ? 1 : globalThis.Bun?.x) Bun.file(x);'],
  ["string-key and parenthesized alias chains", 'n["g"].Bun && Bun.file(x); (n.g).Bun && Bun.file(x);'],
  /** Documented limitation: an optional-chain result that leaves the immediate wrappers (variable, await, literal, call) is not tracked. */
  ["stored optional-chain result called later", 'const f = globalThis.Bun?.file; f("x"); let g; g ??= globalThis.Bun?.file; g("x");'],
  ["optional-chain result through await, array and object literals", 'async function run() { (await globalThis.Bun?.file)("x"); } [globalThis.Bun?.file][0]("x"); ({ f: globalThis.Bun?.file }).f("x");'],
  /** Documents the alias heuristic's trade-off: a non-global object with a truthy `Bun` reaches the branch and throws under Node. */
  ["heuristic: non-global object passed as alias", 'function f(i) { return i.Bun && (() => Bun.file("x")); } f({ Bun: true })();'],
  /** Not modeled: the guard assumes Node's global object has no `Bun` property, so a polyfill getter is outside its contract. */
  ["global Bun getter polyfill", 'Object.defineProperty(globalThis, "Bun", { get: () => shim }); globalThis.Bun && Bun.version;'],
])("Node guard accepts Bun presence tests on global objects and aliases: %s", (_, code) => {
  expect(() => rejectBunRuntime(code, "chunk.js")).not.toThrow();
  expect(() => rejectBunRuntime(code, "chunk.js", undefined, true)).not.toThrow();
});

test.each([
  ["member call", "globalThis.Bun.file(x)"], ["optional call after a member", "globalThis.Bun.file?.(x)"],
  ["captured global member", "const B = globalThis.Bun; B.file();"], ["right operand", "x || globalThis.Bun"],
  ["template-literal key call", "globalThis[`Bun`].file(x)"],
  ["declared alias", "const g = globalThis; g.Bun.file();"], ["parenthesized declared alias", "var g = (global); if (ready) g.Bun.write(x);"],
  ["assigned alias", 'let g; g = globalThis; g.Bun.file("x");'], ["chained assignment alias", "var a, b; a = b = (global); b.Bun.file(x);"],
  ["transitive alias", 'const h = globalThis, g = h; g.Bun.file("x");'], ["transitive assigned alias", "const h = global; let g; g = h; g.Bun.write(x);"],
  ["destructured", "const { Bun: B } = globalThis; B.file(x);"], ["destructured shorthand", "const { Bun } = global; Bun.file(x);"],
  ["destructuring assignment", "let B; ({ Bun: B } = globalThis);"], ["destructured alias", 'const g = globalThis; const { ["Bun"]: B } = g;'],
  ["destructured parameter default", "function f({ Bun } = globalThis) { return Bun.file(x); }"],
  ["grouped optional chain call", '(globalThis.Bun?.file)("x")'], ["grouped optional chain member", "(globalThis.Bun?.file).call(null, x)"],
  ["grouped optional chain construct", 'new (globalThis.Bun?.Glob)("*")'],
  ["sequence alias", 'const g = (0, globalThis); g.Bun.file("x");'], ["conditional alias", "const g = c ? globalThis : x; g.Bun.file(x);"],
  ["|| alias", "const g = a || globalThis; g.Bun.file(x);"], ["?? alias", "const g = a ?? global; g.Bun.file(x);"],
  ["assigned sequence alias", "let g; g = (x, y = global); g.Bun.file(x);"], ["destructured && alias", "const g = a && globalThis; const { Bun } = g;"],
  ["sequence-forwarded chain call", '(0, globalThis.Bun?.file)("x")'], ["assignment-forwarded chain call", 'let f; (f = globalThis.Bun?.file)("x")'],
  ["conditional-forwarded chain call", '(c ? globalThis.Bun?.file : g)("x")'], ["logical-forwarded chain call", '(globalThis.Bun?.file || g)("x")'],
  ["sequence-forwarded chain member", "(0, globalThis.Bun?.Glob).prototype"], ["sequence-forwarded chain construct", 'new (0, globalThis.Bun?.Glob)("*")'],
  ["sequence-forwarded chain tag", "(0, globalThis.Bun?.file)`x`"],
  ["compound guard decided true", 'if (typeof Bun === "undefined" || ready) Bun.serve({});'], ["compound guard unknown", 'if (ready || typeof Bun !== "undefined") Bun.serve({});'],
  ["?? right operand", "globalThis.Bun ?? Bun.file(x)"],
  ["parameter default alias", 'function f(g = globalThis) { g.Bun.file("x"); } f();'], ["arrow parameter default transitive alias", "const h = globalThis; const f = (g = h) => g.Bun.file(x);"],
  ["object destructuring default alias", "const { g = globalThis } = o; g.Bun.file(x);"], ["array destructuring default alias", "const [g = global] = a; g.Bun.file(x);"],
  ["forwarded parameter default alias", "function f({ g } = {}, h = (0, g ?? globalThis)) { h.Bun.file(x); }"],
  ["logical assignment alias", "let g; g ??= globalThis; g.Bun.file(x);"], ["destructured parameter default alias", "function f(g = globalThis) { const { Bun } = g; }"],
  ["earlier sequence operand", "(Bun.file(x), globalThis.Bun) && y"],
  ["parenthesized global base", "(globalThis).Bun.file(x)"], ["sequence global base", "(0, globalThis).Bun.file(x)"],
  ["assignment global base", "(x = globalThis).Bun.file(x)"], ["parenthesized alias base", "const g = globalThis; (g).Bun.file(x)"],
  ["conditional global base", "(c ? globalThis : o).Bun.file(x)"], ["?? right operand after optional chain", "globalThis.Bun?.x ?? Bun.file()"],
  ["parenthesized Bun member", "typeof (Bun).x"],
  ...["??=", "||=", "&&="].flatMap((op) => [
    [`${op} result as member base`, `let g; (g ${op} globalThis).Bun.file("x")`],
    [`${op} result destructured`, `let g; const { Bun } = (g ${op} global);`],
    [`${op}-forwarded chain call`, `let f; (f ${op} globalThis.Bun?.file)("x")`],
  ]),
  ["computed non-literal alias chain", "n[k].Bun && Bun.file(x)"],
  ["parenthesized require", '(require)("bun:sqlite")'], ["parenthesized import.meta", '(import.meta).require("x")'],
  ["parenthesized require under alias", 'i.Bun && (require)("bun:sqlite")'],
  ["undecided conditional in a guard test", "if (c ? globalThis.Bun?.version : 1) Bun.file(x)"],
  ["decided conditional selecting a truthy-unknown branch", "if (false ? globalThis.Bun?.version : 1) Bun.file(x)"],
  ["sequence-tail require", '(0, require)("bun")'], ["sequence-tail import.meta", '(0, import.meta).require("x")'],
  ["nested sequence-tail require under alias", 'i.Bun && (0, (require))("bun:sqlite")'], ["parenthesized import.meta under alias", 'i.Bun && (import.meta).require("x")'], ["sequence-tail global alternate", "(0, globalThis.Bun) ? 0 : Bun.file(x)"], ["alias || inside &&", "i.Bun || ready && Bun.file(x)"],
  ["self is not a Node global", "!self.Bun || Bun.version"], ["window is not a Node global", "window.Bun && Bun.version"],
  ["window is not an alias", "if (window.Bun) Bun.file(x);"],
  ["wrong polarity", "i.Bun || Bun.file(x)"], ["negated alias", "!i.Bun ? 0 : Bun.file(x)"], ["alias alternate", "i.Bun ? 0 : Bun.file(x)"],
  ["unguarded", "Bun.version"], ["second statement unguarded", "i.Bun && Bun.file(x); Bun.write(y)"],
  ["bun: import under alias", 'i.Bun && require("bun:sqlite")'], ["import.meta under alias", 'i.Bun && import.meta.require("x")'],
  ["global member under alias", "i.Bun && globalThis.Bun.file(x)"], ["loose comparison with false", "globalThis.Bun == false || Bun.version"],
  ["getter object is not an alias", "({ get Bun() { return true; } }).Bun && Bun.file(x)"],
  ["shadowed globalThis parameter", "function f(globalThis) { return globalThis.Bun && Bun.version; }"],
  ["shadowed globalThis const", "const globalThis = {}; if (globalThis.Bun) Bun.write(x);"],
])("Node guard still rejects Bun use outside presence tests: %s", (_, code) => {
  expect(() => rejectBunRuntime(code, "chunk.js")).toThrow("Bun-only");
});

test("Node guard follows grouped optional chains through TypeScript wrappers", () => {
  for (const code of ['(globalThis.Bun?.file as any)("x")', '(globalThis.Bun?.file!)("x")', '(<any>globalThis.Bun?.file)("x")', '(globalThis.Bun?.file satisfies unknown)("x")'])
    expect(() => rejectBunRuntime(code, "chunk.ts")).toThrow("Bun-only");
  expect(() => rejectBunRuntime('(globalThis.Bun?.file as any)?.("x"); if ((globalThis.Bun as any) && ready) Bun.file(x); typeof (Bun as any) < "u" && Bun.file(x);', "chunk.ts")).not.toThrow();
  expect(() => rejectBunRuntime("(globalThis as any).Bun.file(x)", "chunk.ts")).toThrow("Bun-only");
  for (const code of ['(require as any)("bun:sqlite")', '(require!)("bun")', '(import.meta as any).require("x")', 'i.Bun && (<any>import.meta).dir'])
    expect(() => rejectBunRuntime(code, "chunk.ts")).toThrow("Bun-only");
  expect(() => rejectBunRuntime('function load(require: any) { return (require as any)("bun:sqlite"); }', "chunk.ts")).not.toThrow();
});

test("Node guard keeps local bindings and non-Node globals outside global-object rules", () => {
  for (const code of [
    "const globalThis = { Bun: {} }; globalThis.Bun.file(x);", "function f(Bun) { return globalThis.Bun || Bun.file(x); }",
    "const g = globalThis; function f(g) { return g.Bun.file(x); }", "let g = globalThis; function f() { let g = {}; return g.Bun.file(x); }",
    "self.Bun.file(x)", "window.Bun.file(x)", "const v = i.Bun?.file(x);", "const g = globalThis; const { Deno } = g;",
    "function f(g = other) { return g.Bun.file(x); }", 'function f(require) { return (0, require)("bun:sqlite"); }',
  ]) expect(() => rejectBunRuntime(code, "chunk.js")).not.toThrow();
});

test("official Node base majors are inferred and conflicting declarations fail", () => {
  expect(nodeMajor(undefined, undefined, "node:22-alpine")).toBe("22");
  expect(nodeMajor(undefined, undefined, "node:24.2.0-bookworm")).toBe("24");
  expect(nodeMajor(undefined, undefined, "gcr.io/distroless/nodejs22-debian13")).toBe("22");
  expect(() => nodeMajor("24", undefined, "node:22-alpine")).toThrow("conflicts");
  expect(() => nodeMajor(undefined, undefined, "node:latest")).toThrow("runtime.node");
  expect(() => nodeMajor(undefined, undefined, undefined, "/local/layout")).toThrow("runtime.node");
});

test.each(["bundle", "source"] as const)("unused dependency adapters do not block Node %s, including app/deps cache hits", async (mode) => {
  const f = await fixture(mode), { dependencyFixture } = await import("./dependency-fixture.ts"), { runImage } = await import("./run-image.ts");
  const deps = await dependencyFixture(join(f.root, "deps"), true), path = join(deps.source, "package.json");
  const manifest = JSON.parse(await readFile(path, "utf8")); manifest.bunko.mode = mode; manifest.bunko.runtime = { kind: "node", node: "24", nodePath: "/usr/local/bin/node" };
  if (mode === "source") {
    manifest.module = "index.js";
    await writeFile(join(deps.source, "index.js"), await readFile(join(deps.source, "src/server.ts")));
    await rm(join(deps.source, "src/server.ts"));
  }
  await writeFile(path, JSON.stringify(manifest));
  await writeFile(join(deps.cache, "fixture-msg@1.0.0@@@1", "bun-adapter.js"), 'import {serve} from "bun"; serve({});');
  await writeFile(join(deps.cache, "fixture-msg@1.0.0@@@1", "index.js"), 'module.exports = typeof Bun !== "undefined" ? Bun.version : "portable-node";');
  const options = { path: deps.source, baseLayout: f.base.directory, installCache: deps.cache, cacheDir: join(f.root, "cache"), gitMetadata: false };
  for (const label of ["cold", "warm"]) {
    const result = await build({ ...options, output: join(f.root, label) });
    expect(await runImage(result, join(f.root, `run-${label}`))).toContain("portable-node");
  }
});

test("Node install mode parses reachable extensionless dependency files from cold and warm layer caches", async () => {
  const f = await fixture(); const { dependencyFixture } = await import("./dependency-fixture.ts"), { runImage } = await import("./run-image.ts");
  const deps = await dependencyFixture(join(f.root, "deps"), true), path = join(deps.source, "package.json"), pkg = join(deps.cache, "fixture-msg@1.0.0@@@1");
  const manifest = JSON.parse(await readFile(path, "utf8")); manifest.bunko.runtime = { kind: "node", node: "24", nodePath: "/usr/local/bin/node" }; await writeFile(path, JSON.stringify(manifest));
  await writeFile(join(pkg, "package.json"), JSON.stringify({ name: "fixture-msg", version: "1.0.0", main: "lib/main" })); await mkdir(join(pkg, "lib"));
  await writeFile(join(pkg, "lib/main"), 'module.exports = "fixture-msg works";\n'); await writeFile(join(pkg, "lib/bun-only"), 'module.exports = Bun.file("/data").size;\n');
  const options = { path: deps.source, baseLayout: f.base.directory, installCache: deps.cache, cacheDir: join(f.root, "cache"), gitMetadata: false };
  for (const label of ["cold", "warm"]) {
    const result = await build({ ...options, output: join(f.root, label) });
    expect(result.cache.find((event) => event.kind === "deps")?.status).toBe(label === "cold" ? "miss" : "local");
    expect(await runImage(result, join(f.root, `run-${label}`))).toBe("fixture-msg works");
  }
  // The dependency layer is a warm cache hit; only the application now reaches the extensionless Bun-only file.
  await writeFile(join(deps.source, "src/server.ts"), 'import value from "fixture-msg/lib/bun-only"; console.log(value);\n');
  await expect(build({ ...options, output: join(f.root, "warm-bun-only") })).rejects.toThrow("Bun-only runtime API in app/node_modules/.bun/fixture-msg@1.0.0/node_modules/fixture-msg/lib/bun-only");
  await writeFile(join(deps.source, "src/server.ts"), 'import message from "fixture-msg"; console.log(message);\n'); await writeFile(join(pkg, "lib/main"), 'module.exports = Bun.file("/data").size;\n');
  await expect(build({ ...options, cacheDir: join(f.root, "cold-cache"), output: join(f.root, "cold-bun-only") })).rejects.toThrow("Bun-only runtime API in app/node_modules/.bun/fixture-msg@1.0.0/node_modules/fixture-msg/lib/main");
});

test("Node guard treats JSX component names and member objects as runtime references", () => {
  for (const code of ["const x = <Bun />", "const x = <Bun.file />", "const x = <globalThis.Bun />"]) expect(() => rejectBunRuntime(code, "component.tsx")).toThrow("Bun-only runtime API");
  for (const code of ["function render(Bun) { return <Bun.file /> }", "const x = <Component Bun='attribute' />", "const x = <Components.Bun />"]) expect(() => rejectBunRuntime(code, "component.tsx")).not.toThrow();
});

test("Node guard rejects JSX member names through global-object aliases", () => {
  for (const code of ["const x = <globalThis.Bun.file />", "const g = globalThis; const x = <g.Bun.file />", "let g; g = global; const x = <g.Bun />"]) expect(() => rejectBunRuntime(code, "component.tsx")).toThrow("Bun-only runtime API");
  expect(() => rejectBunRuntime("const g = globalThis; function render(g) { return <g.Bun.file /> }", "component.tsx")).not.toThrow();
});
