import { afterEach, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProject } from "../packages/bunko/config.ts";
import { bundle, compileFailure, experimentalCompileFlags, selectToolchain } from "../packages/bunko/toolchain.ts";
import { aotFailures, aotSummary, aotWarningReader, parseAotWarnings, validateAotDiagnostics } from "../packages/bunko/aot-diagnostics.ts";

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

test("AOT compiler warnings are parsed without excerpts or build paths, validated as cache input and matched against the policy", () => {
  const outdir = "/tmp/bunko-build/out";
  const stderr = `5 | import(name).catch(() => {});
    ^
\x1b[33mwarn\x1b[0m: TS100064: this import path isn't a constant, so it throws at run time if the file isn't in the executable. Add the file as an entry point, or build with --aot-allow-code-from-disk
   at ${outdir}/index.js:5:1

1 | new RegExp(pattern)
warn: TS100058: a pattern that isn't a constant
   at /elsewhere/index.js:1:1
warn: TS100058: a pattern that isn't a constant
unrelated: TS1: not a warning
`;
  const parsed = parseAotWarnings(stderr, [outdir]);
  expect(parsed).toEqual({ total: 3, counts: { TS100058: 2, TS100064: 1 }, warnings: [
    { code: "TS100064", message: "this import path isn't a constant, so it throws at run time if the file isn't in the executable. Add the file as an entry point, or build with --aot-allow-code-from-disk", file: "index.js", line: 5, column: 1 },
    { code: "TS100058", message: "a pattern that isn't a constant" }, { code: "TS100058", message: "a pattern that isn't a constant" },
  ] });
  expect(Object.keys(parsed.counts)).toEqual(["TS100058", "TS100064"]);
  expect(aotSummary(parsed)).toBe("2 × TS100058, 1 × TS100064");
  expect(validateAotDiagnostics(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  expect(parseAotWarnings("", [outdir])).toEqual({ total: 0, counts: {}, warnings: [] });
  const many = parseAotWarnings("warn: TS100058: x\n".repeat(150), [outdir]);
  expect([many.total, many.warnings.length]).toEqual([150, 100]);
  expect(validateAotDiagnostics(many).total).toBe(150);
  for (const invalid of [{ ...parsed, total: 4 }, { ...parsed, counts: { TS100058: 3 } }, { ...parsed, counts: { nope: 3 } }, { ...parsed, warnings: [{ ...parsed.warnings[0], file: "/host/index.js" }, ...parsed.warnings.slice(1)] }, { ...parsed, warnings: [{ code: "TS100058", message: "x", line: 1 }, ...parsed.warnings.slice(1)] }, { ...parsed, warnings: [{ code: "TS9", message: "x" }, ...parsed.warnings.slice(1)] }]) expect(() => validateAotDiagnostics(invalid)).toThrow(/Invalid AOT/);
  // Streaming input split anywhere gives the same records, and an oversized excerpt line is cut, not retained.
  const reader = aotWarningReader([outdir]);
  for (const piece of (`1 | ${"x".repeat(100_000)}\n` + stderr).match(/[\s\S]{1,7}/g)!) reader.push(piece);
  expect(reader.tail().length).toBeLessThan(8192);
  expect(reader.finish()).toEqual(parsed);
  expect(aotFailures(parsed, "warn")).toEqual([]);
  expect(aotFailures(parsed, "error")).toEqual(["TS100058", "TS100064"]);
  expect(aotFailures(parsed, ["TS100064", "TS100096"])).toEqual(["TS100064"]);
  expect(aotFailures(undefined, "error")).toEqual([]);
});

test("build.aotWarnings is a policy outside the bundler settings and requires build.aot", async () => {
  const root = await mkdtemp(join(tmpdir(), "bunko-compile-test-")); directories.push(root);
  const load = async (bunko: unknown) => { await writeFile(join(root, "package.json"), JSON.stringify({ name: "compile-fixture", module: "index.ts", bunko })); return loadProject({ path: root, mode: "compile" }); };
  await writeFile(join(root, "index.ts"), "console.log(1);");
  expect((await load({ build: { aot: true } })).aotWarnings).toBe("warn");
  expect((await load({ build: { aot: true, aotWarnings: ["TS100064"] } })).aotWarnings).toEqual(["TS100064"]);
  // The policy is not a bundler setting.
  expect((await load({ build: { aot: true, aotWarnings: "error" } })).build).toEqual((await load({ build: { aot: true } })).build);
  for (const aotWarnings of ["fatal", [], ["100064"], [1], true]) await expect(load({ build: { aot: true, aotWarnings } })).rejects.toThrow("build.aotWarnings must be warn, error or a list of compiler codes such as TS100064");
  await expect(load({ build: { aotWarnings: "error" } })).rejects.toThrow("build.aotWarnings requires build.aot");
});

test("a failed compile quotes the AOT compiler's first error and mentions libc only for libc failures", () => {
  expect(compileFailure(1, false, "error: anything")).toBe("Bun compile failed (exit 1)");
  expect(compileFailure(1, true, "   [28ms]  bundle  1 module\n\x1b[31merror\x1b[0m: TS2688: Cannot find type definition file for 'bun-types'.\n    at /tmp/x/tsconfig.json:1:1\nerror: second\n")).toBe("Bun compile failed (exit 1): error: TS2688: Cannot find type definition file for 'bun-types'.; build.aot is experimental");
  expect(compileFailure(2, true, "error: the musl runtime cannot be used from a glibc host\n")).toBe("Bun compile failed (exit 2): error: the musl runtime cannot be used from a glibc host; build.aot is experimental and requires the host libc to match runtime.libc");
  expect(compileFailure(1, true, "")).toBe("Bun compile failed (exit 1); build.aot is experimental, see the compiler output above");
  expect(compileFailure(1, true)).toBe("Bun compile failed (exit 1); build.aot is experimental, see the compiler output above");
});
