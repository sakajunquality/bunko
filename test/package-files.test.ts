import { afterEach, expect, test } from "bun:test";
import { mkdir, readFile, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { guardedBuild } from "../packages/bunko/bundle-worker.ts";
import { locationJoins, locationReferences, resolveReferences } from "../packages/bunko/location-diagnostics.ts";
import { build as rawBuild } from "../packages/bunko/build.ts";
import { loadProject } from "../packages/bunko/config.ts";
import { packageFilesSuggestion, shipPackageFiles, resolvedPackages } from "../packages/bunko/toolchain.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { baseLayout, inspectTar, project, temporary } from "./helpers.ts";
import { dependencyFixture } from "./dependency-fixture.ts";

const build: typeof rawBuild = (options) => rawBuild({ localCache: false, registryCache: false, ...options });
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
async function fixture() { const root = await temporary(); roots.push(root); return root; }

/** A package in Bun's isolated layout, linked from the top-level node_modules. */
async function isolated(root: string, name: string, version: string, files: Record<string, string>, type?: "module") {
  const directory = join(root, `node_modules/.bun/${name}@${version}/node_modules/${name}`);
  await mkdir(directory, { recursive: true });
  await writeFile(join(directory, "package.json"), JSON.stringify({ name, version, main: "lib/index.js", ...(type ? { type } : {}) }));
  for (const [path, content] of Object.entries(files)) { await mkdir(dirname(join(directory, path)), { recursive: true }); await writeFile(join(directory, path), content); }
  await mkdir(join(root, "node_modules"), { recursive: true });
  await symlink(`./.bun/${name}@${version}/node_modules/${name}`, join(root, `node_modules/${name}`));
  return directory;
}

const probeSource = `const { join } = require("node:path");
const { readFileSync } = require("node:fs");
exports.message = () => readFileSync(join(__dirname, "..", "data", "message.txt"), "utf8");
exports.manifest = () => require.resolve("probe/package.json");
exports.where = { __filename };
`;

test("listed packages get their module locations and resolves rewritten to the relocated root", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; import * as esm from "esm-probe"; import other from "other"; console.log(probe, esm, other);\n');
  await isolated(root, "probe", "1.0.0", { "lib/index.js": probeSource, "data/message.txt": "relocated" });
  await isolated(root, "esm-probe", "2.0.0", { "lib/index.js": "export const dir = import.meta.dir;\nexport const url = import.meta.url;\nexport const name = import.meta.filename;\n" }, "module");
  await isolated(root, "other", "1.0.0", { "lib/index.js": "module.exports = __dirname;\n" });
  const result = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out"), external: [], minify: false, sourcemap: "none", define: {},
    packageFiles: ["probe", "esm-probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(result.success).toBe(true);
  const output = await readFile(join(root, "out/main.js"), "utf8");
  for (const literal of ["/app/.bunko-packages/probe@1.0.0/lib", "/app/.bunko-packages/probe@1.0.0/package.json", "/app/.bunko-packages/probe@1.0.0/lib/index.js",
    "/app/.bunko-packages/esm-probe@2.0.0/lib", "file:///app/.bunko-packages/esm-probe@2.0.0/lib/index.js", "/app/.bunko-packages/esm-probe@2.0.0/lib/index.js"]) expect(output).toContain(JSON.stringify(literal));
  // A shorthand property keeps its name.
  expect(output).toMatch(/__filename: "\/app\/\.bunko-packages\/probe@1\.0\.0\/lib\/index\.js"/);
  // Module comments keep the source path; no string literal does.
  expect(output).not.toMatch(/"[^"\n]*node_modules\/\.bun\/(?:esm-)?probe@/);
  expect(output).toMatch(/"[^"\n]*node_modules\/\.bun\/other@1\.0\.0\/node_modules\/other\/lib"/);
  // Relocated references are resolved, so only the unlisted package is still reported.
  expect(result.locations.warnings.map((w) => w.file)).toEqual(["node_modules/.bun/other@1.0.0/node_modules/other/lib/index.js"]);
  expect(result.locations.resolves).toBeUndefined();
  expect(result.locations.packages).toEqual([{ name: "other", declared: false, via: [] }]);
  expect(result.packageFiles).toEqual({ "esm-probe": { "2.0.0": "node_modules/.bun/esm-probe@2.0.0/node_modules/esm-probe" }, probe: { "1.0.0": "node_modules/.bun/probe@1.0.0/node_modules/probe" } });
});

test("each installed version of a listed package is relocated to its own directory", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; import wrapper from "wrapper"; console.log(probe, wrapper);\n');
  await isolated(root, "probe", "1.0.0", { "lib/index.js": "module.exports = __dirname;\n" });
  const wrapper = await isolated(root, "wrapper", "1.0.0", { "lib/index.js": 'module.exports = require("probe");\n' });
  // A second installation nested under the package that depends on it.
  const nested = join(wrapper, "node_modules/probe");
  await mkdir(join(nested, "lib"), { recursive: true });
  await writeFile(join(nested, "package.json"), JSON.stringify({ name: "probe", version: "2.0.0", main: "lib/index.js" }));
  await writeFile(join(nested, "lib/index.js"), "module.exports = __dirname + '2';\n");
  // The same version installed twice, as an isolated layout does per peer set, shares one relocated directory.
  const twin = join(root, "node_modules/.bun/probe@1.0.0+peer/node_modules/probe");
  await mkdir(join(twin, "lib"), { recursive: true });
  await writeFile(join(twin, "package.json"), JSON.stringify({ name: "probe", version: "1.0.0", main: "lib/index.js" }));
  await writeFile(join(twin, "lib/index.js"), "module.exports = __dirname + 'twin';\n");
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; import wrapper from "wrapper"; import twin from "./node_modules/.bun/probe@1.0.0+peer/node_modules/probe/lib/index.js"; console.log(probe, wrapper, twin);\n');
  const result = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out"), external: [], minify: false, sourcemap: "none", define: {},
    packageFiles: ["probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(result.logs.map((entry) => String(entry.message))).toEqual([]);
  const output = await readFile(join(root, "out/main.js"), "utf8");
  expect(output).toContain('"/app/.bunko-packages/probe@1.0.0/lib"');
  expect(output).toContain('"/app/.bunko-packages/probe@1.0.0/lib" + "twin"');
  expect(output).toContain('"/app/.bunko-packages/probe@2.0.0/lib" + "2"');
  expect(result.packageFiles).toEqual({ probe: { "1.0.0": "node_modules/.bun/probe@1.0.0+peer/node_modules/probe", "2.0.0": "node_modules/.bun/wrapper@1.0.0/node_modules/wrapper/node_modules/probe" } });
  // Each version ships its own copy of the listed paths, which must exist in all of them.
  await writeFile(join(nested, "notes.txt"), "two");
  await expect(shipPackageFiles({ probe: ["notes.txt"] }, result.packageFiles, root, join(root, "missing"))).rejects.toThrow('build.packageFiles path "notes.txt" does not exist in "probe@1.0.0"');
  await writeFile(join(twin, "notes.txt"), "one");
  expect(await shipPackageFiles({ probe: ["notes.txt"] }, result.packageFiles, root, join(root, "shipped"))).toBe(2);
  expect([await readFile(join(root, "shipped/.bunko-packages/probe@1.0.0/notes.txt"), "utf8"), await readFile(join(root, "shipped/.bunko-packages/probe@2.0.0/notes.txt"), "utf8")]).toEqual(["one", "two"]);
  // A package without a usable version has no directory to be relocated under.
  await writeFile(join(nested, "package.json"), JSON.stringify({ name: "probe", version: "../2", main: "lib/index.js" }));
  const invalid = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out-invalid"), external: [], minify: false, sourcemap: "none", define: {}, packageFiles: ["probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(invalid.logs.map((entry) => String(entry.message)).join()).toContain('package.json has no usable version to relocate "probe" under');
});

test("resolve references expose the lookup start and the argument count", () => {
  const code = `const { createRequire } = require("node:module");
const elsewhere = createRequire("/somewhere/else/index.js");
const meta = import.meta.require;
require.resolve("a", { paths: [__dirname] }); elsewhere.resolve("b"); meta.resolve("c"); import.meta.require.resolve("d"); require.resolve("e");
`;
  expect(resolveReferences(code, "x.js", () => false).map(({ specifier, local, argumentCount }) => ({ specifier, local, argumentCount }))).toEqual([
    { specifier: "a", local: true, argumentCount: 2 }, { specifier: "b", local: false, argumentCount: 1 }, { specifier: "c", local: true, argumentCount: 1 },
    { specifier: "d", local: true, argumentCount: 1 }, { specifier: "e", local: true, argumentCount: 1 }]);
});

test("only calls that resolve from the calling module are relocated, also when the production tree is shipped", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; console.log(probe);\n');
  await isolated(root, "probe", "1.0.0", { "lib/index.js": `const { createRequire } = require("node:module");
const elsewhere = createRequire("/somewhere/else/index.js");
const meta = import.meta.require;
module.exports = [elsewhere.resolve("probe/package.json"), meta.resolve("probe/package.json")];
` });
  // The complete production tree is shipped because another package is external; relocation still applies to the listed package.
  const result = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out"), minify: false, sourcemap: "none", define: {},
    external: ["kept"], dependencies: ["kept", "probe"], dependenciesShipped: true, packageFiles: ["probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(result.logs.map((entry) => String(entry.message))).toEqual([]);
  const output = await readFile(join(root, "out/main.js"), "utf8");
  // A createRequire resolver starts elsewhere, so it stays a call; an alias of import.meta.require starts at this module.
  expect(output).toContain('elsewhere.resolve("probe/package.json")');
  expect(output).toContain('module.exports = [elsewhere.resolve("probe/package.json"), "/app/.bunko-packages/probe@1.0.0/package.json"]');
  // Every declared dependency stays in node_modules here, so the call left in place resolves and is not reported.
  expect(result.locations.resolves).toBeUndefined();
});

test("class heritage is relocated and a reassigned import.meta.require alias is not", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; console.log(probe);\n');
  await isolated(root, "probe", "1.0.0", { "lib/index.js": `const { createRequire } = require("node:module");
const base = (dir) => class { static dir = dir; };
class Child extends base(__dirname) {}
let req = import.meta.require;
req = createRequire("/somewhere/else/index.js");
module.exports = [Child.dir, require.resolve("probe/package.json"), req.resolve("probe/package.json")];
` });
  const result = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out"), external: [], minify: false, sourcemap: "none", define: {}, packageFiles: ["probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(result.logs.map((entry) => String(entry.message))).toEqual([]);
  const output = await readFile(join(root, "out/main.js"), "utf8");
  expect(output).toContain('extends base("/app/.bunko-packages/probe@1.0.0/lib")');
  expect(output).toContain('"/app/.bunko-packages/probe@1.0.0/package.json", req.resolve("probe/package.json")');
  // The call left in place is still reported, although another call with the same specifier was rewritten.
  expect(result.locations.resolves).toEqual({ total: 1, warnings: [{ code: "BUNKO_PACKAGE_RESOLVE", file: "node_modules/.bun/probe@1.0.0/node_modules/probe/lib/index.js", line: 6, column: 69, specifier: "probe/package.json" }] });
});

test("relocated resolves use CommonJS conditions", async () => {
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; console.log(probe);\n');
  await isolated(root, "dual", "1.0.0", { "cjs/index.js": "module.exports = 1;\n", "esm/index.js": "export default 1;\n" });
  const dual = join(root, "node_modules/.bun/dual@1.0.0/node_modules/dual/package.json");
  await writeFile(dual, JSON.stringify({ name: "dual", version: "1.0.0", exports: { ".": { import: "./esm/index.js", require: "./cjs/index.js" }, "./package.json": "./package.json" } }));
  await isolated(root, "probe", "1.0.0", { "lib/index.js": 'module.exports = require.resolve("dual");\n' });
  await symlink("../../dual@1.0.0/node_modules/dual", join(root, "node_modules/.bun/probe@1.0.0/node_modules/dual"));
  const result = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out"), external: [], minify: false, sourcemap: "none", define: {}, packageFiles: ["dual", "probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(result.logs.map((entry) => String(entry.message))).toEqual([]);
  const output = await readFile(join(root, "out/main.js"), "utf8");
  // require.resolve picks the require condition, as the call would at run time.
  expect(output).toContain('"/app/.bunko-packages/dual@1.0.0/cjs/index.js"');
});

test("a resolve whose result is loaded is marked, so relocation leaves it a runtime lookup", () => {
  // Bun rejects these loads itself today; a literal would turn them into build-time imports of an image path.
  const code = 'require(require.resolve("a")); import(require.resolve("b")); import.meta.require(require.resolve("c")); __require(require.resolve("d")); path.dirname(require.resolve("e"));\n';
  expect(resolveReferences(code, "x.js", () => false).map(({ specifier, loaded }) => [specifier, loaded])).toEqual([["a", true], ["b", true], ["c", true], ["d", true], ["e", false]]);
  // Parentheses and TypeScript wrappers are transparent.
  expect(resolveReferences('require((require.resolve("p"))); require(require.resolve("q") as string); require(require.resolve("r")!);\n', "x.ts", () => false).map(({ specifier, loaded }) => [specifier, loaded])).toEqual([["p", true], ["q", true], ["r", true]]);
  // A wrapped callee and an alias of require load as well.
  expect(resolveReferences('(require)(require.resolve("s")); const load = require; load(require.resolve("t"));\n', "x.js", () => false).map(({ specifier, loaded }) => [specifier, loaded])).toEqual([["s", true], ["t", true]]);
  // A resolver alias loads too, whatever its name.
  expect(resolveReferences('const load = import.meta.require; load(require.resolve("f")); const other = (x) => x; other(require.resolve("g"));\n', "x.js", () => false).map(({ specifier, loaded }) => [specifier, loaded])).toEqual([["f", true], ["g", false]]);
});

test("aliases written through patterns or loops are not treated as starting at the calling module", () => {
  const prefix = "const elsewhere = require(\"node:module\").createRequire(\"/x.js\");\n";
  for (const write of ["[req] = [elsewhere];", "({ req } = { req: elsewhere });", "for (req of [elsewhere]) {}", "for (req in {}) {}", "[...req] = [];", "({ a: req = elsewhere } = {});", "(req) = elsewhere;", "[(req)] = [elsewhere];"]) {
    const code = `${prefix}let req = import.meta.require;\n${write}\nreq.resolve("probe");\n`;
    expect(resolveReferences(code, "x.js", () => false).map((call) => call.local)).toEqual([false]);
  }
  // A second declaration of a function-scoped binding writes it too.
  for (const write of ["var req = elsewhere;", "for (var req of [elsewhere]) {}", "var { req } = { req: elsewhere };"]) {
    const code = `${prefix}var req = import.meta.require;\n${write}\nreq.resolve("probe");\n`;
    expect(resolveReferences(code, "x.js", () => false).map((call) => call.local)).toEqual([false]);
  }
  expect(resolveReferences(`let req = import.meta.require;\nreq.resolve("probe");\n`, "x.js", () => false).map((call) => call.local)).toEqual([true]);
});

test("resolver aliases of require and wrapped resolvers are recognized", () => {
  const code = 'const req = require; req.resolve("a"); (require).resolve("b"); const meta = (import.meta.require); meta.resolve("c"); (require.resolve)("d");\n';
  expect(resolveReferences(code, "x.js", () => false).map(({ specifier, local }) => [specifier, local])).toEqual([["a", true], ["b", true], ["c", true], ["d", true]]);
  expect(resolveReferences('let req = require; req = other; req.resolve("e");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  // Aliases of a replaced require, and replacements through loops, are not local either.
  expect(resolveReferences('require = other; const load = require; load.resolve("g");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  expect(resolveReferences('for (require of resolvers) {}\nrequire.resolve("h");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  // Overriding a resolve method anywhere in the module leaves every call to run.
  expect(resolveReferences('const req = require; req.resolve = custom; req.resolve("i"); require.resolve("j");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false, false]);
  expect(resolveReferences('delete import.meta.require.resolve; import.meta.require.resolve("k");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  for (const write of ['({ resolve: require.resolve } = custom);', 'for (req.resolve of resolvers) {}', '[req["resolve"]] = [custom];', 'require.resolve++;']) expect(resolveReferences(`const req = require; ${write} require.resolve("l");\n`, "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  // Replacing import.meta.require leaves its calls and aliases to run.
  expect(resolveReferences('import.meta.require = other; import.meta.require.resolve("m"); const req = import.meta.require; req.resolve("n");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false, false]);
  // Aliases of aliases are resolvers and loaders too.
  expect(resolveReferences('const first = require; const load = first; load(load.resolve("o"));\n', "x.js", () => false).map(({ local, loaded }) => [local, loaded])).toEqual([[true, true]]);
  // An alias inherits the uncertainty of what it copies, and declaration order does not matter.
  expect(resolveReferences('let r = require; r = other; const q = r; q.resolve("p");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  expect(resolveReferences('function f() { const load = r; return load.resolve("q"); }\nconst r = require;\n', "x.js", () => false).map(({ local }) => local)).toEqual([true]);
  // A resolve anywhere inside what a loader loads stays, and a parameter is another possible value of a var alias.
  expect(resolveReferences('const req = require; require(flag ? req.resolve("r") : "node:path");\n', "x.js", () => false).map(({ loaded }) => loaded)).toEqual([true]);
  expect(resolveReferences('function locate(req) { if (!req) { var req = require; } return req.resolve("s"); }\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  // A write through a computed key that is not a known name may replace resolve, so every call is left.
  expect(resolveReferences('const req = require; req["re" + "solve"] = custom; req.resolve("t");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  expect(resolveReferences('const req = require; req[key] = custom; req.resolve("u");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  expect(resolveReferences('const req = require; req.cache = {}; req.resolve("v");\n', "x.js", () => false).map(({ local }) => local)).toEqual([true]);
  // An unrelated computed write leaves resolvers alone; one on import.meta or a later alias of a resolver does not.
  expect(resolveReferences('const cache = {}; cache[key] = value; require.resolve("w");\n', "x.js", () => false).map(({ local }) => local)).toEqual([true]);
  expect(resolveReferences('import.meta[key] = value; import.meta.require.resolve("x");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  expect(resolveReferences('function f() { q[key] = value; }\nconst p = require; const q = p; require.resolve("y");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  expect(resolveReferences('require[key] = value; require.resolve("z");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
  // A CommonJS module may replace its own require.
  expect(resolveReferences('require = require("node:module").createRequire("/elsewhere/index.js");\nrequire.resolve("f");\n', "x.js", () => false).map(({ local }) => local)).toEqual([false]);
});

test("location references see through wrapped import.meta and skip private names", () => {
  const code = 'read((import.meta).url, (import.meta as ImportMeta).dirname, import /* c */ .meta.dir);\nclass X { #__dirname = 1; get() { return this.#__dirname; } }\n';
  expect(locationReferences(code, "x.ts", undefined, true).map(({ expression }) => expression)).toEqual(["import.meta.url", "import.meta.dirname", "import.meta.dir"]);
});

test("location references that a loader loads are left for Bun and reported", async () => {
  const code = 'require(__dirname + "/a.json"); import(`${import.meta.dir}/b.js`); const load = require; load(path.join(__dirname, "c")); read(__dirname);\n';
  expect(locationReferences(code, "x.js", undefined, true).map(({ loaded }) => loaded)).toEqual([true, true, true, false]);
  expect(locationReferences('const first = require; const load = first; load(__dirname + "/x");\n', "x.js", undefined, true).map(({ loaded }) => loaded)).toEqual([true]);
  expect(locationReferences('function f() { const load = r; load(__dirname); }\nconst r = require;\n', "x.js", undefined, true).map(({ loaded }) => loaded)).toEqual([true]);
  // A loader assigned after its declaration is a loader too.
  expect(locationReferences('let load;\nload = require;\nload(__dirname + "/x");\nlet other;\nother = 1;\nother(__dirname);\n', "x.js", undefined, true).map(({ loaded }) => loaded)).toEqual([true, false]);
  // A renamed createRequire still makes a loader.
  expect(locationReferences('import { createRequire as make } from "node:module";\nconst load = make(import.meta.url);\nload(__dirname + "/data.json");\nconst { createRequire: other } = require("module");\nconst again = other(__filename);\nagain(__dirname);\n', "x.js", undefined, true).map(({ expression, loaded }) => [expression, loaded])).toEqual([["import.meta.url", false], ["__dirname", true], ["__filename", false], ["__dirname", true]]);
  // A loader alias is a lexical binding: an unrelated parameter with the same name is not one.
  expect(locationReferences('function init() { const load = require; load("fs"); }\nfunction read(load) { return load(__dirname); }\n', "x.js", undefined, true).map(({ loaded }) => loaded)).toEqual([false]);
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; console.log(probe);\n');
  await isolated(root, "probe", "1.0.0", { "lib/index.js": 'module.exports = [require(__dirname + "/data.json").ok, __dirname];\n', "lib/data.json": '{"ok":true}' });
  const build = (packageFiles?: string[]) => guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, packageFiles ? "out" : "plain"), external: [], minify: false, sourcemap: "none", define: {}, ...(packageFiles ? { packageFiles, packageFilesRoot: "/app/.bunko-packages" } : {}) });
  const [relocatedBuild, plain] = [await build(["probe"]), await build()];
  // Bun treats the load exactly as it does without relocation, rather than resolving an image path that does not exist yet.
  expect(relocatedBuild.logs.map((entry) => String(entry.message))).toEqual(plain.logs.map((entry) => String(entry.message)));
  expect(relocatedBuild.logs.map((entry) => String(entry.message)).join("\n")).not.toContain(".bunko-packages");
  expect(relocatedBuild.locations.warnings.map(({ file, line, expression }) => [file, line, expression])).toEqual([["node_modules/.bun/probe@1.0.0/node_modules/probe/lib/index.js", 1, "__dirname"]]);
});

test("location references report writes, and relocating a package that writes one fails", async () => {
  expect(locationReferences('import.meta.url = "x"; (__dirname) = "y"; ({ __filename } = {}); __dirname++; delete import.meta.dir; read(__dirname, import.meta.dir);\n', "x.js", undefined, true).map(({ expression, written }) => [expression, written])).toEqual([
    ["import.meta.url", true], ["__dirname", true], ["__filename", true], ["__dirname", true], ["import.meta.dir", true], ["__dirname", false], ["import.meta.dir", false]]);
  const root = await fixture();
  await writeFile(join(root, "package.json"), '{"type":"module"}');
  await writeFile(join(root, "main.ts"), 'import probe from "probe"; console.log(probe);\n');
  await isolated(root, "probe", "1.0.0", { "lib/index.js": "export let where = import.meta.dir;\nimport.meta.dir = '/elsewhere';\n" }, "module");
  const result = await guardedBuild({ root, contextRoot: root, entrypoint: "main.ts", outdir: join(root, "out"), external: [], minify: false, sourcemap: "none", define: {}, packageFiles: ["probe"], packageFilesRoot: "/app/.bunko-packages" });
  expect(result.success).toBe(false);
  expect(result.logs.map((entry) => String(entry.message)).join("\n")).toContain('build.packageFiles cannot relocate node_modules/.bun/probe@1.0.0/node_modules/probe/lib/index.js:2:1: the package writes import.meta.dir');
});

test("resolved package names come from the specifier's package root, whatever its subpath", () => {
  const warning = (specifier: string) => ({ code: "BUNKO_PACKAGE_RESOLVE" as const, file: "x.js", line: 1, column: 1, specifier });
  expect(resolvedPackages({ total: 0, warnings: [], resolves: { total: 3, warnings: [warning("probe/"), warning("@scope/pkg/./x"), warning("other/a/../b")] } } as never)).toEqual(["@scope/pkg", "other", "probe"]);
});

async function dataFixture(root: string, packageFiles?: Record<string, unknown>) {
  const f = await dependencyFixture(root, false);
  const installed = join(f.cache, "fixture-msg@1.0.0@@@1");
  await writeFile(join(installed, "index.js"), `const { dirname, join } = require("node:path");
const { readFileSync } = require("node:fs");
const version = JSON.parse(readFileSync(require.resolve("fixture-msg/package.json"), "utf8")).version;
module.exports = readFileSync(join(__dirname, "data", "message.txt"), "utf8").trim() + " " + version + " " + dirname(__filename);
`);
  await mkdir(join(installed, "data/nested"), { recursive: true });
  await writeFile(join(installed, "data/message.txt"), "fixture data\n");
  await writeFile(join(installed, "data/nested/extra.txt"), "extra\n");
  const workdir = join(root, "image-root/srv");
  const manifest = JSON.parse(await readFile(join(f.source, "package.json"), "utf8"));
  manifest.bunko = { ...manifest.bunko, workdir, ...(packageFiles ? { build: { packageFiles } } : {}) };
  await writeFile(join(f.source, "package.json"), JSON.stringify(manifest));
  return { ...f, installed, workdir, manifest };
}

test("bundle-mode builds ship listed package files at the relocated root and the output reads them", async () => {
  const root = await fixture(), base = await baseLayout(join(root, "base"));
  const f = await dataFixture(root, { "fixture-msg": ["data", "package.json"] });
  const options = { path: f.source, baseLayout: base, installCache: f.cache, gitMetadata: false, push: false };
  const report = join(root, "report.json");
  const result = await build({ ...options, output: join(root, "out"), report });
  expect((await Bun.file(report).json()).buildParameters.packageFiles).toEqual({ "fixture-msg": ["data", "package.json"] });
  expect(result.images[0]!.locations!.total).toBe(0);
  expect(result.images[0]!.locations!.resolves).toBeUndefined();
  const files = await inspectTar(new BlobStore(result.layout!).path(result.layers.at(-1)!.descriptor.digest));
  const prefix = f.workdir.slice(1);
  expect(files.filter((file) => file.name === `${prefix}/.bunko-packages` || file.name.startsWith(`${prefix}/.bunko-packages/`)).map((file) => file.name.slice(prefix.length + 1)).sort()).toEqual([
    ".bunko-packages", ".bunko-packages/fixture-msg@1.0.0", ".bunko-packages/fixture-msg@1.0.0/data", ".bunko-packages/fixture-msg@1.0.0/data/message.txt",
    ".bunko-packages/fixture-msg@1.0.0/data/nested", ".bunko-packages/fixture-msg@1.0.0/data/nested/extra.txt", ".bunko-packages/fixture-msg@1.0.0/package.json"]);
  // Materialize the application layer at its image path; the build snapshot and its node_modules no longer exist.
  for (const file of files) if (file.content !== null && file.name.startsWith(`${prefix}/`)) { await mkdir(dirname(`/${file.name}`), { recursive: true }); await writeFile(`/${file.name}`, file.content); }
  const child = Bun.spawn([process.execPath, join(f.workdir, "src/server.js")], { cwd: root, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  expect({ stdout, stderr, exit }).toEqual({ stdout: `fixture data 1.0.0 ${f.workdir}/.bunko-packages/fixture-msg@1.0.0\n`, stderr: "", exit: 0 });
  // The list is part of the application identity.
  f.manifest.bunko.build.packageFiles = { "fixture-msg": ["data"] };
  await writeFile(join(f.source, "package.json"), JSON.stringify(f.manifest));
  const changed = await build({ ...options, output: join(root, "changed") });
  expect(changed.layers.at(-1)!.descriptor.digest).not.toBe(result.layers.at(-1)!.descriptor.digest);
});

test("without build.packageFiles the embedded build path still fails the build", async () => {
  const root = await fixture(), base = await baseLayout(join(root, "base"));
  const f = await dataFixture(root);
  const error = await build({ path: f.source, baseLayout: base, installCache: f.cache, gitMetadata: false, push: false, output: join(root, "out") }).catch((error: Error) => error);
  // The error names exactly the packages whose path is embedded, with a setting to start from.
  expect((error as Error).message).toBe('Bundle contains a build snapshot path in src/server.js. Add "fixture-msg" to bunko.external so it stays in node_modules with its module-relative files. To relocate this package, start from "build": {"packageFiles": {"fixture-msg":["data/message.txt","package.json"]}}: the paths are those found next to the references, and an empty list only rewrites the references, so add any other file the package reads. Module-location warnings cannot waive embedded build paths.');
});

test("an empty list relocates the references of a package without shipping files", async () => {
  const root = await fixture(), base = await baseLayout(join(root, "base"));
  const f = await dataFixture(root, { "fixture-msg": [] });
  const result = await build({ path: f.source, baseLayout: base, installCache: f.cache, gitMetadata: false, push: false, output: join(root, "out") });
  const files = await inspectTar(new BlobStore(result.layout!).path(result.layers.at(-1)!.descriptor.digest));
  expect(files.some((file) => file.name.includes(".bunko-packages"))).toBe(false);
  expect(files.find((file) => file.name.endsWith("src/server.js"))!.content!.toString()).toContain(`${f.workdir}/.bunko-packages/fixture-msg@1.0.0`);
});

test("location joins collect the literal paths that follow a directory reference", () => {
  expect(locationJoins(`const path = require("node:path");
path.join(__dirname, "..", "protos"); path.resolve(__dirname, "../protos/", name); fs.readFileSync(__dirname + "/data/a.json");
load(import.meta.dir, "templates", file); join(import.meta.dirname, "./x/../y.txt"); join(__dirname); join(__dirname, name, "late"); join(__filename, "no");
join(other, "skipped"); \`\${__dirname}/tpl\`;`, "x.js")).toEqual(["../protos", "data/a.json", "templates", "y.txt"]);
  expect(locationJoins("export const a = 1;", "x.js")).toEqual([]);
});

test("the suggested setting lists every embedded or resolved package with the paths that exist", async () => {
  const root = await fixture();
  const gax = "node_modules/.bun/gax@6.14.0/node_modules/gax", storage = "node_modules/storage";
  for (const [path, content] of Object.entries({
    [`${gax}/build/src/grpc.js`]: 'exports.root = require("node:path").join(__dirname, "..", "protos"); exports.gone = join(__dirname, "missing"); exports.out = join(__dirname, "../../../outside"); exports.dep = join(__dirname, "../../node_modules/x");',
    [`${gax}/build/protos/a.proto`]: "", [`${gax}/node_modules/x/index.js`]: "",
    [`${storage}/build/util.js`]: "function unused() { return __dirname; }", "src/server.ts": "",
  })) { await mkdir(dirname(join(root, path)), { recursive: true }); await writeFile(join(root, path), content); }
  await mkdir(join(root, "node_modules/.bun/outside"), { recursive: true });
  const inputs = [`${gax}/build/src/grpc.js`, `${storage}/build/util.js`, "src/server.ts"].map((path) => join(root, path));
  const locations = { total: 0, warnings: [], resolves: { total: 3, warnings: ["spanner/package.json", "spanner", "gax/../x"].map((specifier) => ({ code: "BUNKO_PACKAGE_RESOLVE" as const, file: "a.js", line: 1, column: 1, specifier })) } };
  const embedded = new Map([["gax", gax], ["storage", storage]]);
  expect(await packageFilesSuggestion(embedded, locations, inputs, root, {})).toBe('To relocate these packages, start from "build": {"packageFiles": {"gax":["build/protos"],"spanner":["package.json"],"storage":[]}}: the paths are those found next to the references, and an empty list only rewrites the references, so add any other file the package reads');
  // Packages already listed keep their value and are not suggested again.
  expect(await packageFilesSuggestion(embedded, locations, inputs, root, { gax: ["build/protos"], spanner: ["x"] })).toBe('To relocate this package, start from "build": {"packageFiles": {"gax":["build/protos"],"spanner":["x"],"storage":[]}}: the paths are those found next to the references, and an empty list only rewrites the references, so add any other file the package reads');
  expect(await packageFilesSuggestion(new Map(), { total: 0, warnings: [] }, inputs, root, {})).toBeUndefined();
});

test("a package located only through require.resolve is shipped and listed in the bundled inventory", async () => {
  const root = await fixture(), base = await baseLayout(join(root, "base"));
  const f = await dataFixture(root, { "fixture-msg": ["package.json"] });
  await writeFile(join(f.source, "src/server.ts"), 'import { readFileSync } from "node:fs";\nconsole.log(JSON.parse(readFileSync(require.resolve("fixture-msg/package.json"), "utf8")).name);\n');
  const result = await build({ path: f.source, baseLayout: base, installCache: f.cache, gitMetadata: false, push: false, output: join(root, "out") });
  expect(result.images[0]!.bundledInventory!.map((entry) => [entry.path, entry.name, entry.version])).toEqual([["node_modules/.bun/fixture-msg@1.0.0/node_modules/fixture-msg", "fixture-msg", "1.0.0"]]);
});

test("listed packages and paths must be loaded by the bundle and exist", async () => {
  const root = await fixture(), base = await baseLayout(join(root, "base"));
  const cases: [Record<string, unknown>, string][] = [
    [{ "fixture-dev": ["index.js"] }, 'build.packageFiles lists "fixture-dev", which the bundle does not load'],
    [{ "fixture-msg": ["missing"] }, 'build.packageFiles path "missing" does not exist in "fixture-msg"'],
  ];
  for (const [index, [packageFiles, message]] of cases.entries()) {
    const f = await dataFixture(join(root, `case-${index}`), packageFiles);
    await expect(build({ path: f.source, baseLayout: base, installCache: f.cache, gitMetadata: false, push: false, output: join(root, `out-${index}`) })).rejects.toThrow(message);
  }
});

test("shipped package files are copied as regular files and directories only", async () => {
  const root = await fixture(), directory = "node_modules/.bun/probe@1.0.0/node_modules/probe";
  await mkdir(join(root, directory, "data/deep"), { recursive: true });
  await writeFile(join(root, directory, "data/deep/a.txt"), "a");
  await writeFile(join(root, directory, "tool.sh"), "#!/bin/sh\n", { mode: 0o700 });
  const out = join(root, "out");
  expect(await shipPackageFiles({ probe: ["data", "tool.sh"] }, { probe: { "1.0.0": directory } }, root, out)).toBe(2);
  expect(await readFile(join(out, ".bunko-packages/probe@1.0.0/data/deep/a.txt"), "utf8")).toBe("a");
  expect((await stat(join(out, ".bunko-packages/probe@1.0.0/tool.sh"))).mode & 0o777).toBe(0o755);
  // The reserved directory must not come from Bun's own output.
  await expect(shipPackageFiles({ probe: ["data"] }, { probe: { "1.0.0": directory } }, root, out)).rejects.toThrow("Bun output already contains .bunko-packages");
  // A link anywhere on a listed path is refused, not only at its end.
  await symlink("data", join(root, directory, "alias"));
  await expect(shipPackageFiles({ probe: ["alias/deep/a.txt"] }, { probe: { "1.0.0": directory } }, root, join(root, "through-link"))).rejects.toThrow('build.packageFiles path "alias/deep/a.txt" in "probe" contains a symbolic link');
  await symlink("a.txt", join(root, directory, "data/deep/link.txt"));
  await expect(shipPackageFiles({ probe: ["data"] }, { probe: { "1.0.0": directory } }, root, join(root, "linked"))).rejects.toThrow('build.packageFiles path "data" in "probe" contains a symbolic link');
  // Native binaries skip the architecture and libc checks of dependency layers, so they are refused.
  await writeFile(join(root, directory, "data/deep/addon.node"), "anything");
  await expect(shipPackageFiles({ probe: ["data"] }, { probe: { "1.0.0": directory } }, root, join(root, "native"))).rejects.toThrow('build.packageFiles path "data" in "probe" contains a native binary (data/deep/addon.node)');
  await rm(join(root, directory, "data/deep/addon.node"));
  await writeFile(join(root, directory, "data/deep/libx.so.1"), Buffer.from([0x7f, 0x45, 0x4c, 0x46, 2, 1, 1]));
  await expect(shipPackageFiles({ probe: ["data"] }, { probe: { "1.0.0": directory } }, root, join(root, "elf"))).rejects.toThrow('contains a native binary (data/deep/libx.so.1)');
  await rm(join(root, directory, "data/deep/libx.so.1"));
  for (const recorded of [{ probe: { "1.0.0": "/abs/node_modules/probe" } }, { probe: { "1.0.0": "node_modules/../../x" } }, { probe: { "1.0.0": "src/probe" } }, { probe: { "1.0.0": 1 } }, { probe: { "../1": directory } }]) await expect(shipPackageFiles({ probe: ["data"] }, recorded, root, join(root, "invalid"))).rejects.toThrow("Invalid relocated package directory");
});

test("build.packageFiles rejects unsupported keys, paths, externals and source mode", async () => {
  const root = await fixture();
  const load = async (bunko: Record<string, unknown>, extra: Record<string, unknown> = {}) => { await project(root, { ...extra, bunko }); return loadProject({ path: root }); };
  for (const key of ["./local", "/abs", "node:fs", "fs", "pkg/sub", "@scope", ""]) await expect(load({ build: { packageFiles: { [key]: ["data"] } } })).rejects.toThrow("build.packageFiles key");
  for (const value of [["../data"], ["/abs"], ["a//b"], ["./data"], [""], ["data/"], ["a\\b"], "data", [1]]) await expect(load({ build: { packageFiles: { pkg: value } } })).rejects.toThrow("build.packageFiles value");
  await expect(load({ build: { packageFiles: [] } })).rejects.toThrow("build.packageFiles");
  await expect(load({ external: ["pkg"], build: { packageFiles: { pkg: ["data"] } } }, { dependencies: { pkg: "1.0.0" } })).rejects.toThrow("is in bunko.external");
  await expect(load({ mode: "source", build: { packageFiles: { pkg: ["data"] } } })).rejects.toThrow("Source mode does not accept bundler build settings");
  // Relocation resolves with Bun's conditions, which a Node runtime would not apply.
  await expect(load({ runtime: { kind: "node" }, build: { packageFiles: { pkg: ["data"] } } })).rejects.toThrow("build.packageFiles is not supported with runtime.kind node");
  expect((await load({ build: { packageFiles: { pkg: ["data", "package.json"], "@scope/name": ["build/protos"] } } })).build.packageFiles).toEqual({ pkg: ["data", "package.json"], "@scope/name": ["build/protos"] });
  expect((await load({ build: { packageFiles: {} } })).build.packageFiles).toBeUndefined();
  // An empty list relocates the package's references without shipping a file.
  expect((await load({ build: { packageFiles: { pkg: [] } } })).build.packageFiles).toEqual({ pkg: [] });
});
