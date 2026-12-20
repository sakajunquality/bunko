import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "../packages/bunko/config.ts";
import { bundle, experimentalCompileFlags, selectToolchain } from "../packages/bunko/toolchain.ts";

const directories: string[] = [];
afterEach(async () => { await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });

test("compile rejects emitted HTML, CSS and client assets before invoking the compiler", async () => {
  const root = await mkdtemp(join(tmpdir(), "bunko-compile-test-")); directories.push(root);
  await writeFile(join(root, "package.json"), JSON.stringify({ name: "compile-fixture", module: "index.ts" }));
  await writeFile(join(root, "index.ts"), 'import page from "./index.html"; Bun.serve({routes:{"/":page}});');
  await writeFile(join(root, "index.html"), '<html><head><link rel="stylesheet" href="./style.css"></head><body><script type="module" src="./client.ts"></script></body></html>');
  await writeFile(join(root, "style.css"), "body { color: red }");
  await writeFile(join(root, "client.ts"), 'console.log("client");');
  const project = await loadProject({ path: root, mode: "compile" });
  await expect(bundle(project, await selectToolchain(), root, () => {})).rejects.toThrow("Compile mode requires a single JavaScript output");
  expect(await Bun.file(join(root, ".bunko-build/out/bunko-app")).exists()).toBe(false);
});

test("build.trim is a compile-only boolean that leaves other build identities unchanged and requires Bun 1.5", async () => {
  const root = await mkdtemp(join(tmpdir(), "bunko-compile-test-")); directories.push(root);
  const load = async (build: unknown, mode = "compile") => { await writeFile(join(root, "package.json"), JSON.stringify({ name: "compile-fixture", module: "index.ts", bunko: { build } })); return loadProject({ path: root, mode: mode as "compile" }); };
  await writeFile(join(root, "index.ts"), "console.log(1);");
  expect((await load({ trim: true })).build).toMatchObject({ trim: true });
  for (const build of [{}, { trim: false }]) expect(Object.keys((await load(build)).build)).not.toContain("trim");
  await expect(load({ trim: "yes" })).rejects.toThrow("build.trim must be boolean");
  await expect(load({ trim: true }, "bundle")).rejects.toThrow("build.trim requires compile mode");
  expect(experimentalCompileFlags({}, "1.4.5")).toEqual([]);
  expect(experimentalCompileFlags({ trim: true }, "1.5.0")).toEqual(["--trim"]);
  expect(() => experimentalCompileFlags({ trim: true }, "1.4.5")).toThrow("build.trim requires a Bun 1.5 or later toolchain");
});
