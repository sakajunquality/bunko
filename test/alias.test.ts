import { afterEach, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build as rawBuild } from "../packages/bunko/build.ts";
import { loadProject } from "../packages/bunko/config.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { baseLayout, inspectTar, project, temporary } from "./helpers.ts";

const build: typeof rawBuild = (options) => rawBuild({ localCache: false, registryCache: false, ...options });
const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

const entry = `import { sub } from "dep/sub";
import { viaRequire } from "./legacy.cjs";
console.log(sub);
if (process.argv[2] === "canvas") await import("@napi-rs/canvas");
if (process.argv[2] === "vite") viaRequire();
`;

test("build.alias replaces exact specifiers with project files for static, dynamic and require imports", async () => {
  const root = await temporary(); roots.push(root);
  const base = await baseLayout(join(root, "base")), source = join(root, "source");
  const alias = { "@napi-rs/canvas": "./stubs/throw.js", vite: "./stubs/throw.js", "dep/sub": "./stubs/sub.ts" };
  await project(source, { bunko: { build: { alias } } }, entry);
  await mkdir(join(source, "stubs"));
  await writeFile(join(source, "src/legacy.cjs"), 'exports.viaRequire = () => require("vite");\n');
  await writeFile(join(source, "stubs/throw.js"), 'throw new Error("stubbed module");\n');
  await writeFile(join(source, "stubs/sub.ts"), 'export const sub: string = "aliased";\n');
  const report = join(root, "report.json");
  const result = await build({ path: source, baseLayout: base, output: join(root, "out"), gitMetadata: false, report });
  // The report records the mapping in specifier order.
  expect(Object.entries((await Bun.file(report).json()).buildParameters.alias)).toEqual([["@napi-rs/canvas", "./stubs/throw.js"], ["dep/sub", "./stubs/sub.ts"], ["vite", "./stubs/throw.js"]]);
  const files = await inspectTar(new BlobStore(result.layout!).path(result.layers.at(-1)!.descriptor.digest));
  const output = join(root, "server.js"); await writeFile(output, files.find((file) => file.name === "app/src/server.js")!.content!);
  const run = async (...args: string[]) => {
    const child = Bun.spawn([process.execPath, output, ...args], { stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    return { stdout, stderr, exit };
  };
  // A stub runs only when its import is reached.
  expect(await run()).toEqual({ stdout: "aliased\n", stderr: "", exit: 0 });
  for (const path of ["canvas", "vite"]) { const reached = await run(path); expect(reached.exit).not.toBe(0); expect(reached.stderr).toContain("stubbed module"); }
  // The mapping is part of the application identity.
  await writeFile(join(source, "package.json"), JSON.stringify({ name: "hello", module: "src/server.ts", type: "module", bunko: { build: { alias: { ...alias, "dep/sub": "./stubs/other.ts" } } } }));
  await writeFile(join(source, "stubs/other.ts"), 'export const sub = "other";\n');
  const changed = await build({ path: source, baseLayout: base, output: join(root, "changed"), gitMetadata: false });
  expect(changed.layers.at(-1)!.descriptor.digest).not.toBe(result.layers.at(-1)!.descriptor.digest);
});

test("build.alias rejects unsupported keys, targets, externals and missing files before bundling", async () => {
  const root = await temporary(); roots.push(root);
  const load = async (bunko: Record<string, unknown>, extra: Record<string, unknown> = {}) => { await project(root, { ...extra, bunko }); return loadProject({ path: root }); };
  for (const key of ["./local", "/abs", "node:fs", "fs", "pkg/", "@scope", "pkg\\file", ""]) await expect(load({ build: { alias: { [key]: "./stub.js" } } })).rejects.toThrow("build.alias key");
  for (const value of ["stub.js", "../stub.js", "./a/../stub.js", "./stub.json", "/abs/stub.js", "./dir/", "./a//b.js"]) await expect(load({ build: { alias: { pkg: value } } })).rejects.toThrow("build.alias value");
  await expect(load({ build: { alias: { pkg: 1 } } })).rejects.toThrow("build.alias");
  await expect(load({ external: ["pkg"], build: { alias: { "pkg/sub": "./stub.js" } } }, { dependencies: { pkg: "1.0.0" } })).rejects.toThrow("is in bunko.external");
  await expect(load({ mode: "source", build: { alias: { pkg: "./stub.js" } } })).rejects.toThrow("Source mode does not accept bundler build settings");
  expect((await load({ build: { alias: { pkg: "./stub.js", "@scope/pkg/deep/file.js": "./src/stub.ts" } } })).build.alias).toEqual({ pkg: "./stub.js", "@scope/pkg/deep/file.js": "./src/stub.ts" });
  expect((await load({ build: { alias: {} } })).build.alias).toBeUndefined();
  const base = await baseLayout(join(root, "base"));
  await project(join(root, "missing"), { bunko: { build: { alias: { pkg: "./absent.js" } } } }, 'import "pkg";\n');
  await expect(build({ path: join(root, "missing"), baseLayout: base, output: join(root, "out"), gitMetadata: false })).rejects.toThrow("build.alias target ./absent.js");
});
