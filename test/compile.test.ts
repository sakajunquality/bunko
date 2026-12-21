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

test("build.trim and build.aot are compile-only booleans that leave other build identities unchanged", async () => {
  const root = await mkdtemp(join(tmpdir(), "bunko-compile-test-")); directories.push(root);
  const load = async (build: unknown, mode = "compile") => { await writeFile(join(root, "package.json"), JSON.stringify({ name: "compile-fixture", module: "index.ts", bunko: { build } })); return loadProject({ path: root, mode: mode as "compile" }); };
  await writeFile(join(root, "index.ts"), "console.log(1);");
  expect((await load({ trim: true, aot: true })).build).toMatchObject({ trim: true, aot: true });
  for (const build of [{}, { trim: false, aot: false }]) expect(Object.keys((await load(build)).build)).not.toContain("trim"), expect(Object.keys((await load(build)).build)).not.toContain("aot");
  for (const key of ["trim", "aot"]) {
    await expect(load({ [key]: "yes" })).rejects.toThrow(`build.${key} must be boolean`);
    await expect(load({ [key]: true }, "bundle")).rejects.toThrow(`build.${key} requires compile mode`);
  }
});

test("experimental compile flags require Bun 1.5 and AOT refuses to cross-compile", () => {
  const linux = { platform: "linux", arch: "arm64" };
  expect(experimentalCompileFlags({}, "1.4.5", "arm64", linux)).toEqual([]);
  expect(experimentalCompileFlags({ trim: true }, "1.5.0", "amd64", { platform: "darwin", arch: "arm64" })).toEqual(["--trim"]);
  expect(experimentalCompileFlags({ trim: true, aot: true }, "1.5.0", "arm64", linux)).toEqual(["--trim", "--aot"]);
  expect(experimentalCompileFlags({ aot: true }, "1.5.0", "amd64", { platform: "linux", arch: "x64" })).toEqual(["--aot"]);
  for (const key of ["trim", "aot"] as const) expect(() => experimentalCompileFlags({ [key]: true }, "1.4.5", "arm64", linux)).toThrow(`build.${key} requires a Bun 1.5 or later toolchain`);
  expect(() => experimentalCompileFlags({ aot: true }, "1.5.0", "amd64", linux)).toThrow("build.aot cannot cross-compile: run bunko on linux/amd64");
  expect(() => experimentalCompileFlags({ aot: true }, "1.5.0", "arm64", { platform: "darwin", arch: "arm64" })).toThrow("host is darwin/arm64");
});

test("a named entrypoint in compile mode names the single-file form", async () => {
  const root = await mkdtemp(join(tmpdir(), "bunko-compile-test-")); directories.push(root);
  const load = async (bunko: unknown) => { await writeFile(join(root, "package.json"), JSON.stringify({ name: "compile-fixture", module: "index.ts", bunko })); return loadProject({ path: root, mode: "compile" }); };
  await writeFile(join(root, "index.ts"), "console.log(1);"); await writeFile(join(root, "worker.ts"), "console.log(2);");
  await expect(load({ entrypoints: { api: "index.ts" } })).rejects.toThrow('Named entrypoints require bundle mode or source mode; compile mode takes a single file: replace entrypoints with "entrypoint": "index.ts"');
  await expect(load({ entrypoints: { api: "index.ts" }, defaultEntrypoint: "api" })).rejects.toThrow('replace entrypoints and defaultEntrypoint with "entrypoint": "index.ts"');
  await expect(load({ entrypoints: { api: "index.ts", worker: "worker.ts" } })).rejects.toThrow("build each one as its own compile-mode target, or dispatch on process.argv inside one entrypoint");
});
