import { afterEach, expect, test } from "bun:test";
import { mkdir, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { baseCapabilities } from "../packages/bunko/base-capabilities.ts";
import { build } from "../packages/bunko/build.ts";
import { checkBase } from "../packages/bunko/check-base.ts";
import { inspectELF, type NativeBinary } from "../packages/bunko/deps.ts";
import { assertNativeMetadata } from "../packages/bunko/native-metadata.ts";
import type { BaseFilesystem } from "../packages/bunko/runtime-layer.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { canonicalJSON } from "../packages/oci/digest.ts";
import { LayoutSource, resolveBase } from "../packages/oci/source.ts";
import type { ImageIndex, Platform } from "../packages/oci/types.ts";
import { baseLayout, temporary } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
async function root() { const directory = await temporary(); roots.push(directory); return directory; }

/** Minimal ELF64 shared object: one PT_LOAD covering the file and a PT_DYNAMIC with NEEDED, RPATH and RUNPATH tags.
 * `extra` appends raw dynamic tags whose values are string-table offsets of the given strings. */
function addon(needed: string[], paths: { rpath?: string; runpath?: string } = {}, extra: [number, string][] = [], machine = 62) {
  const tags: [number, number][] = [];
  let strings = "\0";
  const string = (value: string) => { const offset = Buffer.byteLength(strings); strings += value + "\0"; return offset; };
  for (const name of needed) tags.push([1, string(name)]);
  if (paths.rpath !== undefined) tags.push([15, string(paths.rpath)]);
  if (paths.runpath !== undefined) tags.push([29, string(paths.runpath)]);
  for (const [tag, value] of extra) tags.push([tag, string(value)]);
  const table = 256 + (tags.length + 3) * 16;
  tags.push([5, table], [10, Buffer.byteLength(strings)], [0, 0]);
  const bytes = Buffer.alloc(table + Buffer.byteLength(strings));
  bytes.write("\x7fELF"); bytes[4] = 2; bytes[5] = 1; bytes[6] = 1;
  bytes.writeUInt16LE(3, 16); bytes.writeUInt16LE(machine, 18); bytes.writeBigUInt64LE(64n, 32); bytes.writeUInt16LE(56, 54); bytes.writeUInt16LE(2, 56);
  bytes.write(strings, table);
  segment(bytes, 0, 1, 0, bytes.length); segment(bytes, 1, 2, 256, tags.length * 16);
  for (const [i, [tag, value]] of tags.entries()) { bytes.writeBigUInt64LE(BigInt(tag), 256 + i * 16); bytes.writeBigUInt64LE(BigInt(value), 264 + i * 16); }
  return bytes;
}
/** Overwrites program header `index` with type, file offset (also used as address) and file size. */
function segment(bytes: Buffer, index: number, type: number, offset: number | bigint, size: number | bigint) {
  const at = 64 + index * 56; bytes.writeUInt32LE(type, at); bytes.writeBigUInt64LE(BigInt(offset), at + 8);
  bytes.writeBigUInt64LE(BigInt(offset), at + 16); bytes.writeBigUInt64LE(BigInt(size), at + 32);
}

function trees() {
  const base: BaseFilesystem = new Map([["usr/lib/libc.so.6", { type: "file", mode: 0o755, size: 8 }]]), packaged: BaseFilesystem = new Map();
  const file = (tree: BaseFilesystem, path: string) => tree.set(path, { type: "file", mode: 0o644, size: 8 });
  const link = (tree: BaseFilesystem, path: string, target: string) => tree.set(path, { type: "symlink", link: target, mode: 0o777, size: 0 });
  return { base, packaged, file, link };
}
const binary = (path: string, runpath?: string[]): NativeBinary => ({ path, architecture: "amd64", needed: ["libc.so.6", "libdep.so.1"], ...(runpath ? { runpath } : {}) });
const dependency = (result: ReturnType<typeof baseCapabilities>) => result.requirements.find((item) => item.name === "libdep.so.1")!;

test("inspectELF records DT_RUNPATH entries, or DT_RPATH when no DT_RUNPATH exists, from the dynamic section", async () => {
  const directory = await root(), path = join(directory, "addon.node"), platform = { os: "linux", architecture: "amd64" } as const;
  await writeFile(path, addon(["libdep.so.1"], { rpath: "/opt/ignored", runpath: "$ORIGIN/../lib::${ORIGIN}/vendor" }));
  expect(await inspectELF(path, platform)).toEqual({ path, architecture: "amd64", needed: ["libdep.so.1"], runpath: ["$ORIGIN/../lib", "${ORIGIN}/vendor"] });
  await writeFile(path, addon(["libdep.so.1"], { rpath: "/opt/vendor/lib" }));
  expect((await inspectELF(path, platform))?.runpath).toEqual(["/opt/vendor/lib"]);
  await writeFile(path, addon(["libdep.so.1"]));
  expect(await inspectELF(path, platform)).toEqual({ path, architecture: "amd64", needed: ["libdep.so.1"] });
});

test("$ORIGIN RUNPATH into a sibling package directory is provided by the application", () => {
  const { base, packaged, file } = trees();
  file(packaged, "app/node_modules/@scope/libdep/lib/libdep.so.1");
  const native = [binary("app/node_modules/@scope/addon/lib/addon.node", ["$ORIGIN/../../libdep/lib"])];
  const result = baseCapabilities(base, {}, "/app", native, packaged);
  expect(dependency(result)).toEqual({ name: "libdep.so.1", requiredBy: "app/node_modules/@scope/addon/lib/addon.node", candidates: [], status: "provided-by-application", resolvedPath: "/app/node_modules/@scope/libdep/lib/libdep.so.1" });
  expect(result.missingFromBase).toEqual([]);
  expect(result.runtimeCompatibilityVerified).toBe(false);
  // Without the packaged layers (check-base), RUNPATH is not consulted.
  expect(baseCapabilities(base, {}, "/app", native).missingFromBase.map((item) => item.name)).toEqual(["libdep.so.1"]);
});

test("$ORIGIN RUNPATH follows a pnpm-style symlinked sibling within the packaged layers", () => {
  const { base, packaged, file, link } = trees(), store = "app/node_modules/.pnpm";
  file(packaged, `${store}/a@1/node_modules/@scope/a/lib/x.node`);
  link(packaged, `${store}/a@1/node_modules/@scope/libdep`, "../../../libdep@1/node_modules/@scope/libdep");
  file(packaged, `${store}/libdep@1/node_modules/@scope/libdep/lib/libdep.so.1`);
  const result = baseCapabilities(base, {}, "/app", [binary(`${store}/a@1/node_modules/@scope/a/lib/x.node`, ["$ORIGIN/../../libdep/lib"])], packaged);
  expect(dependency(result)).toMatchObject({ status: "provided-by-application", resolvedPath: `/${store}/a@1/node_modules/@scope/libdep/lib/libdep.so.1` });
  expect(result.missingFromBase).toEqual([]);
});

test("${ORIGIN} is expanded like $ORIGIN, and later RUNPATH entries are consulted", () => {
  const { base, packaged, file } = trees();
  file(packaged, "app/node_modules/pkg/vendor/libdep.so.1");
  const result = baseCapabilities(base, {}, "/app", [binary("app/node_modules/pkg/build/addon.node", ["$ORIGIN/absent", "$LIB", "${ORIGIN}/../vendor"])], packaged);
  expect(dependency(result)).toMatchObject({ status: "provided-by-application", resolvedPath: "/app/node_modules/pkg/vendor/libdep.so.1" });
});

test("absolute RUNPATH entries resolve against the base plus packaged layers", () => {
  const { base, packaged, file, link } = trees();
  file(packaged, "app/node_modules/@scope/libdep/lib/libdep.so.1");
  // The base has no library of that name anywhere, so only the RUNPATH lookup can supply it.
  const unlisted = (result: ReturnType<typeof baseCapabilities>) => expect(result.sharedLibraries.map((item) => item.name)).not.toContain("libdep.so.1");
  const direct = baseCapabilities(base, {}, "/app", [binary("app/node_modules/@scope/addon/addon.node", ["/app/node_modules/@scope/libdep/lib"])], packaged);
  unlisted(direct);
  expect(dependency(direct)).toMatchObject({ status: "provided-by-application", candidates: [], resolvedPath: "/app/node_modules/@scope/libdep/lib/libdep.so.1" });
  // A base link into the packaged tree is followed in memory.
  link(base, "opt/libdep", "/app/node_modules/@scope/libdep");
  const viaBase = baseCapabilities(base, {}, "/app", [binary("app/node_modules/@scope/addon/addon.node", ["/opt/libdep/lib"])], packaged);
  unlisted(viaBase);
  expect(dependency(viaBase)).toMatchObject({ status: "provided-by-application", candidates: [], resolvedPath: "/opt/libdep/lib/libdep.so.1" });
  // The same RUNPATH without the packaged layers resolves nothing.
  expect(dependency(baseCapabilities(base, {}, "/app", [binary("app/node_modules/@scope/addon/addon.node", ["/opt/libdep/lib"])])).status).toBe("missing-from-base");
});

test("a base library reached through an absolute RUNPATH stays present by name", () => {
  const { base, packaged, file } = trees();
  file(base, "opt/vendor/lib/libdep.so.1");
  const present = baseCapabilities(base, {}, "/app", [binary("app/node_modules/@scope/addon/addon.node", ["/opt/vendor/lib"])], packaged);
  expect(dependency(present)).toMatchObject({ status: "present", candidates: ["/opt/vendor/lib/libdep.so.1"] });
});

test("unresolved, escaping and unsupported RUNPATH entries stay missing from the base", () => {
  const { base, packaged, file, link } = trees();
  file(packaged, "app/node_modules/pkg/lib/libdep.so.1"); file(packaged, "opt/libdep/lib/libdep.so.1");
  const status = (runpath: string[], path = "app/node_modules/pkg/build/addon.node") => dependency(baseCapabilities(base, {}, "/app", [binary(path, runpath)], packaged)).status;
  // A directory that does not exist in the image.
  expect(status(["$ORIGIN/../../missing/lib"])).toBe("missing-from-base");
  // `..` beyond the image root is not clamped to `/`.
  expect(status(["$ORIGIN/../../../../../../opt/libdep/lib"])).toBe("missing-from-base");
  expect(status(["/../opt/libdep/lib"])).toBe("missing-from-base");
  // Repeated leading slashes do not hide the traversal from absolute normalization.
  for (const entry of ["//../opt/libdep/lib", "//a/../../opt/libdep/lib", "///../../opt/libdep/lib", "$ORIGIN/../../../../../..//../opt/libdep/lib"]) expect(status([entry])).toBe("missing-from-base");
  // ...while repeated slashes that stay inside the image still resolve.
  expect(status(["//opt//libdep/./lib"])).toBe("provided-by-application");
  // Unsupported loader tokens and relative entries are not expanded.
  expect(status(["$ORIGIN/../$LIB"])).toBe("missing-from-base");
  expect(status(["$PLATFORM/lib", "lib", "$ORIGINAL/../lib"])).toBe("missing-from-base");
  // A link whose target climbs above the image root is not followed.
  link(packaged, "app/node_modules/escape", "../../../../opt/libdep");
  expect(status(["/app/node_modules/escape/lib"])).toBe("missing-from-base");
  // Absolute link targets with repeated leading slashes are checked the same way.
  for (const [name, target] of [["double", "//../opt/libdep"], ["nested", "//a/../../opt/libdep"], ["triple", "///../opt/libdep"]]) {
    link(packaged, `app/node_modules/${name}`, target!);
    expect(status([`/app/node_modules/${name}/lib`])).toBe("missing-from-base");
  }
  link(packaged, "app/node_modules/inside", "//opt//libdep");
  expect(status(["/app/node_modules/inside/lib"])).toBe("provided-by-application");
  // A link cycle is not resolved and does not break inspection.
  link(packaged, "app/node_modules/cycle", "cycle");
  expect(status(["/app/node_modules/cycle/lib"])).toBe("missing-from-base");
  // An empty file does not satisfy the requirement.
  packaged.set("app/node_modules/pkg/empty/libdep.so.1", { type: "file", mode: 0o644, size: 0 });
  expect(status(["$ORIGIN/../empty"])).toBe("missing-from-base");
});

test("vendored builds resolve RUNPATH companions in the packaged layers, including on dependency-cache hits", async () => {
  const directory = await root(), source = join(directory, "source"), base = await baseLayout(join(directory, "base"));
  const file = async (path: string, content: string | Buffer) => { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), content); };
  const store = "node_modules/.pnpm";
  await file("package.json", JSON.stringify({ name: "runpath-app", dependencies: { "@scope/a": "1.0.0" }, bunko: { mode: "source", depsSource: "vendored", entrypoint: "server.js" } }));
  await file("server.js", 'console.log("ok");\n');
  await file(`${store}/@scope+a@1.0.0/node_modules/@scope/a/package.json`, JSON.stringify({ name: "@scope/a", version: "1.0.0" }));
  await file(`${store}/@scope+a@1.0.0/node_modules/@scope/a/lib/a.node`, addon(["libdep.so.1", "libabsent.so.2"], { runpath: "$ORIGIN/../../libdep/lib:$ORIGIN/../../../../../../../../../../opt/lib" }));
  await file(`${store}/@scope+libdep@1.0.0/node_modules/@scope/libdep/package.json`, JSON.stringify({ name: "@scope/libdep", version: "1.0.0" }));
  await file(`${store}/@scope+libdep@1.0.0/node_modules/@scope/libdep/lib/libdep.so.1`, addon([]));
  await symlink("../../../@scope+libdep@1.0.0/node_modules/@scope/libdep", join(source, store, "@scope+a@1.0.0/node_modules/@scope/libdep"));
  await mkdir(join(source, "node_modules/@scope"), { recursive: true });
  await symlink("../.pnpm/@scope+a@1.0.0/node_modules/@scope/a", join(source, "node_modules/@scope/a"));
  const options = (name: string) => ({ path: source, baseLayout: base, push: false, gitMetadata: false, registryCache: false, cacheDir: join(directory, "cache"), output: join(directory, name), report: join(directory, `${name}.json`) });
  for (const name of ["cold", "warm"]) {
    const logs: string[] = [];
    const result = await build({ ...options(name), log: (message) => logs.push(message) });
    if (name === "warm") expect(result.cache.find((event) => event.kind === "deps")!.status).toBe("local");
    const warnings = logs.join("").split("\n").filter((line) => line.startsWith("BUNKO_MISSING_BASE_LIBRARY"));
    expect(warnings).toEqual([`BUNKO_MISSING_BASE_LIBRARY: base lacks libabsent.so.2, required by app/${store}/@scope+a@1.0.0/node_modules/@scope/a/lib/a.node; application libraries outside its RUNPATH/RPATH and runtime loader compatibility remain unchecked`]);
    const report = JSON.parse(await readFile(join(directory, `${name}.json`), "utf8"));
    expect(report.images[0].baseCapabilities.requirements.map((item: { name: string; status: string; resolvedPath?: string }) => [item.name, item.status, item.resolvedPath])).toEqual([
      ["libabsent.so.2", "missing-from-base", undefined],
      ["libdep.so.1", "provided-by-application", `/app/${store}/@scope+a@1.0.0/node_modules/@scope/libdep/lib/libdep.so.1`],
    ]);
    expect(report.images[0].native[0].runpath).toEqual(["$ORIGIN/../../libdep/lib", "$ORIGIN/../../../../../../../../../../opt/lib"]);
  }
});

test("inspectELF rejects truncated or out-of-bounds segments and string tables", async () => {
  const directory = await root(), path = join(directory, "addon.node"), platform = { os: "linux", architecture: "amd64" } as const;
  const rejects = async (bytes: Buffer, message: string) => { await writeFile(path, bytes); await expect(inspectELF(path, platform)).rejects.toThrow(message); };
  const valid = () => addon(["libdep.so.1"], { runpath: "$ORIGIN/../lib" });
  // PT_DYNAMIC extending past the end of the file.
  let bytes = valid(); segment(bytes, 1, 2, 256, bytes.length); await rejects(bytes, "Invalid ELF segment bounds");
  // PT_LOAD extending past the end of the file, as in a truncated copy.
  await rejects(valid().subarray(0, valid().length - 4), "Invalid ELF segment bounds");
  // Offsets and addresses beyond safe integer arithmetic.
  bytes = valid(); segment(bytes, 1, 2, 1n << 62n, 16); await rejects(bytes, "Invalid ELF segment bounds");
  bytes = valid(); bytes.writeBigUInt64LE(1n << 62n, 64 + 16); await rejects(bytes, "Invalid ELF segment bounds");
  // Program headers beyond the file.
  bytes = valid(); bytes.writeBigUInt64LE(BigInt(bytes.length), 32); await rejects(bytes, "Truncated ELF segment");
  // A string table that starts inside the only PT_LOAD but ends beyond it.
  bytes = valid(); segment(bytes, 0, 1, 0, bytes.length - 2); await rejects(bytes, "Invalid ELF string table");
  // A string table outside every PT_LOAD.
  bytes = valid(); bytes.writeBigUInt64LE(BigInt(bytes.length + 64), 256 + 2 * 16 + 8); await rejects(bytes, "Invalid ELF string table");
  // A NEEDED offset outside the string table.
  bytes = valid(); bytes.writeBigUInt64LE(1_000_000n, 264); await rejects(bytes, "Invalid ELF dependency name");
});

test("over-limit or ambiguous RUNPATH/RPATH is not consulted, and NEEDED keeps main's unbounded behavior", async () => {
  const directory = await root(), path = join(directory, "addon.node"), platform = { os: "linux", architecture: "amd64" } as const;
  const inspect = async (bytes: Buffer) => { await writeFile(path, bytes); return inspectELF(path, platform); };
  const entries = (count: number, length = 0) => Array.from({ length: count }, (_, i) => `/opt/${i}`.padEnd(length, "x")).join(":");
  // Each of these parses as main did, with NEEDED intact and no RUNPATH recorded.
  for (const paths of [
    { runpath: entries(65) }, { runpath: `/${"a".repeat(4096)}` }, { runpath: `/${"é".repeat(2048)}` }, { runpath: entries(5, 4000) },
    { runpath: "/opt/a", extra: [[29, "/opt/b"]] as [number, string][] }, { rpath: "/opt/a", extra: [[15, "/opt/b"]] as [number, string][] },
  ]) expect(await inspect(addon(["libdep.so.1"], paths, paths.extra))).toEqual({ path, architecture: "amd64", needed: ["libdep.so.1"] });
  // An unterminated or out-of-table RUNPATH offset is ignored rather than failing the file, as main ignored RUNPATH.
  let bytes = addon(["libdep.so.1"], { runpath: "/opt/lib" }); bytes.writeBigUInt64LE(1_000_000n, 264 + 16);
  expect(await inspect(bytes)).toEqual({ path, architecture: "amd64", needed: ["libdep.so.1"] });
  bytes = addon([], { runpath: "/opt/lib" }); bytes[bytes.length - 1] = 0x61;
  expect(await inspect(bytes)).toEqual({ path, architecture: "amd64", needed: [] });
  // Boundaries are UTF-8 bytes: a 4,096-byte entry (multibyte included) and 16 KiB in total are consulted.
  const ascii = `/${"a".repeat(4095)}`, multibyte = `/${"é".repeat(2047)}x`;
  expect([Buffer.byteLength(ascii), Buffer.byteLength(multibyte)]).toEqual([4096, 4096]);
  expect((await inspect(addon(["libdep.so.1"], { runpath: `${ascii}:${multibyte}` })))?.runpath).toEqual([ascii, multibyte]);
  const total = entries(4, 4000) + ":/" + "b".repeat(16 * 1024 - Buffer.byteLength(entries(4, 4000)) - 2);
  expect(Buffer.byteLength(total)).toBe(16 * 1024);
  expect((await inspect(addon(["libdep.so.1"], { runpath: total })))?.runpath).toHaveLength(5);
  expect((await inspect(addon(["libdep.so.1"], { runpath: total + "c" })))?.runpath).toBeUndefined();
  // Empty entries are dropped; 64 entries are consulted.
  expect((await inspect(addon(["libdep.so.1"], { runpath: `${":".repeat(8000)}/opt/lib` })))?.runpath).toEqual(["/opt/lib"]);
  expect((await inspect(addon(["libdep.so.1"], { runpath: entries(64) })))?.runpath).toHaveLength(64);
  // No new NEEDED count or name-length limit: main accepted these, and so do the parser and cache validation.
  const many = await inspect(addon(Array.from({ length: 1100 }, (_, i) => `lib${i}.so`), { runpath: "/opt/lib" }));
  expect(many?.needed).toHaveLength(1100);
  expect(() => assertNativeMetadata(many!, "record")).not.toThrow();
  const long = await inspect(addon([`lib${"x".repeat(5000)}.so`]));
  expect(long?.needed[0]).toHaveLength(5006);
  expect(() => assertNativeMetadata(long!, "record")).not.toThrow();
});

test("cache records are held to what the parser can produce, measured in bytes", () => {
  const valid = { path: "app/node_modules/pkg/addon.node", needed: ["libdep.so.1", ""], runpath: ["$ORIGIN/../lib"] };
  expect(() => assertNativeMetadata(valid, "record")).not.toThrow();
  for (const accepted of [[`/${"a".repeat(4095)}`], [`/${"é".repeat(2047)}x`], Array.from({ length: 64 }, (_, i) => `/opt/${i}`)]) expect(() => assertNativeMetadata({ ...valid, runpath: accepted }, "record")).not.toThrow();
  expect(() => assertNativeMetadata({ ...valid, path: "é".repeat(2048) }, "record")).not.toThrow();
  for (const hostile of [
    { ...valid, runpath: Array.from({ length: 65 }, (_, i) => `/opt/${i}`) },
    { ...valid, runpath: [`/${"a".repeat(4096)}`] }, { ...valid, runpath: [`/${"é".repeat(2048)}`] },
    { ...valid, runpath: Array.from({ length: 5 }, (_, i) => `/${String(i).repeat(4000)}`) },
    { ...valid, runpath: [] }, { ...valid, runpath: [""] }, { ...valid, runpath: ["/a:/b"] }, { ...valid, runpath: ["/a\0b"] }, { ...valid, runpath: "/opt/lib" }, { ...valid, runpath: [7] },
    { ...valid, needed: Array.from({ length: 65_537 }, () => "x") }, { ...valid, needed: ["a\0b"] }, { ...valid, needed: [1] }, { ...valid, needed: "libdep.so.1" },
    { ...valid, path: "a".repeat(4097) }, { ...valid, path: "é".repeat(2049) }, { ...valid, path: "" }, { ...valid, path: 1 },
  ]) expect(() => assertNativeMetadata(hostile, "record")).toThrow();
});

test("check-base report validation counts UTF-8 bytes with the shared limits", async () => {
  const directory = await root(), base = await baseLayout(join(directory, "base")), report = join(directory, "report.json");
  const check = async (path: string, name: string) => {
    await writeFile(report, JSON.stringify({ schemaVersion: 2, images: [{ platform: { os: "linux", architecture: "amd64" }, native: [{ path, architecture: "amd64", needed: [name] }] }] }));
    return checkBase({ baseLayout: base, requirementsReport: report });
  };
  // Exactly 4,096 bytes is accepted for both fields, in ASCII and multibyte spellings (main rejected a 4,096-character name).
  expect((await check(`a${"b".repeat(4095)}`, `l${"i".repeat(4095)}`)).platforms[0]!.capabilities.missingFromBase).toHaveLength(1);
  expect((await check("é".repeat(2048), `${"é".repeat(2047)}xy`)).platforms[0]!.capabilities.missingFromBase).toHaveLength(1);
  // One byte more is rejected, including a multibyte string of fewer than 4,096 characters (main accepted it).
  await expect(check("app/addon.node", "é".repeat(2049))).rejects.toThrow("Invalid native requirements in report");
  await expect(check("é".repeat(2049), "libdep.so.1")).rejects.toThrow("Invalid native requirements in report");
  await expect(check("app/addon.node", "x".repeat(4097))).rejects.toThrow("Invalid native requirements in report");
  await expect(check("app/addon.node", "lib\tdep")).rejects.toThrow("Invalid native requirements in report");
});

test("RUNPATH resolution stops after its lookup budget without failing the advisory", () => {
  const { base, packaged, file } = trees();
  file(packaged, "srv/lib/lib0.so");
  const needed = Array.from({ length: 1024 }, (_, i) => `lib${i}.so`), runpath = Array.from({ length: 64 }, (_, i) => `/opt/${i}`);
  const one: NativeBinary = { path: "app/node_modules/pkg/one.node", architecture: "amd64", needed, runpath };
  // Repeated lookups are memoized, so a second binary with the same metadata adds none.
  const memoized = baseCapabilities(base, {}, "/app", [one, { ...one, path: "app/node_modules/pkg/two.node" }], packaged);
  expect(memoized.missingFromBase).toHaveLength(2048);
  expect(memoized.unchecked.some((item) => item.includes("distinct lookups"))).toBe(false);
  // Past the budget, a library that would resolve stays missing and the report says resolution was cut short.
  const exhausted = baseCapabilities(base, {}, "/app", [one, { ...one, path: "app/node_modules/pkg/two.node", runpath: ["/srv/lib"] }], packaged);
  expect(exhausted.requirements.find((item) => item.requiredBy.endsWith("two.node") && item.name === "lib0.so")!.status).toBe("missing-from-base");
  expect(exhausted.unchecked).toContain("RUNPATH/RPATH resolution beyond 65536 distinct lookups");
  // Within the budget the same library resolves.
  expect(baseCapabilities(base, {}, "/app", [{ ...one, path: "app/node_modules/pkg/two.node", runpath: ["/srv/lib"] }], packaged).requirements.find((item) => item.name === "lib0.so")!.status).toBe("provided-by-application");
});

test("install-mode builds resolve RUNPATH companions cold and on dependency-cache hits; hostile cache records are ignored", async () => {
  const directory = await root(), source = join(directory, "app"), cache = join(directory, "npm-cache"), layers = join(directory, "layers"), base = await baseLayout(join(directory, "base"));
  const file = async (path: string, content: string | Buffer) => { await mkdir(dirname(path), { recursive: true }); await writeFile(path, content); };
  const integrity = `sha512-${Buffer.alloc(64, 1).toString("base64")}`;
  await file(join(source, "package.json"), JSON.stringify({ name: "runpath-install", dependencies: { "@scope/a": "1.0.0" }, bunko: { mode: "source", entrypoint: "server.js" } }));
  await file(join(source, "server.js"), 'console.log("ok");\n');
  await file(join(source, "bun.lock"), JSON.stringify({ lockfileVersion: 1, configVersion: 1, workspaces: { "": { name: "runpath-install", dependencies: { "@scope/a": "1.0.0" } } },
    packages: { "@scope/a": ["@scope/a@1.0.0", "", { dependencies: { "@scope/libdep": "1.0.0" } }, integrity], "@scope/libdep": ["@scope/libdep@1.0.0", "", {}, integrity] } }));
  await file(join(cache, "@scope/a@1.0.0@@@1/package.json"), JSON.stringify({ name: "@scope/a", version: "1.0.0", dependencies: { "@scope/libdep": "1.0.0" } }));
  await file(join(cache, "@scope/a@1.0.0@@@1/lib/a.node"), addon(["libdep.so.1", "libabsent.so.2"], { runpath: "$ORIGIN/../../libdep/lib" }));
  await file(join(cache, "@scope/libdep@1.0.0@@@1/package.json"), JSON.stringify({ name: "@scope/libdep", version: "1.0.0" }));
  await file(join(cache, "@scope/libdep@1.0.0@@@1/lib/libdep.so.1"), addon([]));
  const run = async (name: string) => {
    const logs: string[] = [];
    const result = await build({ path: source, baseLayout: base, push: false, gitMetadata: false, registryCache: false, cacheDir: layers, installCache: cache, output: join(directory, name), log: (message) => logs.push(message) });
    const requirements = result.images[0]!.baseCapabilities!.requirements.filter((item) => item.name === "libdep.so.1");
    expect(requirements).toHaveLength(1);
    expect(requirements[0]).toMatchObject({ status: "provided-by-application", resolvedPath: expect.stringMatching(/^\/app\/node_modules\/.*\/@scope\/libdep\/lib\/libdep\.so\.1$/) });
    expect(logs.join("").split("\n").filter((line) => line.startsWith("BUNKO_MISSING_BASE_LIBRARY")).map((line) => line.split(",")[0])).toEqual(["BUNKO_MISSING_BASE_LIBRARY: base lacks libabsent.so.2"]);
    return { result, logs: logs.join("") };
  };
  expect((await run("cold")).result.cache.find((event) => event.kind === "deps")!.status).toBe("miss");
  const warm = await run("warm");
  expect(warm.result.cache.find((event) => event.kind === "deps")!.status).toBe("local");
  // The cache record carries RUNPATH; an over-limit record is rejected like any invalid entry, and the layer is rebuilt.
  const records = join(layers, "keys", "deps"), [record] = await readdir(records);
  const metadata = JSON.parse(await readFile(join(records, record!), "utf8"));
  const addonRecord = (value: { native: NativeBinary[] }) => value.native.find((item) => item.path.endsWith("/a.node"))!;
  expect(addonRecord(metadata).runpath).toEqual(["$ORIGIN/../../libdep/lib"]);
  addonRecord(metadata).runpath = Array.from({ length: 65 }, (_, i) => `/opt/${i}`);
  await writeFile(join(records, record!), JSON.stringify(metadata));
  const hostile = await run("hostile");
  expect(hostile.logs).toContain("Ignoring invalid local deps cache");
  expect(hostile.result.cache.find((event) => event.kind === "deps")!.status).toBe("miss");
});

/** Replaces each U+0001 placeholder byte in the string table (DT_STRTAB onward) with 0xff, which is never valid UTF-8. */
function invalidUTF8(bytes: Buffer) {
  let table = 0;
  for (let at = 256; !table; at += 16) if (bytes.readBigUInt64LE(at) === 5n) table = Number(bytes.readBigUInt64LE(at + 8));
  for (let i = table; i < bytes.length; i++) if (bytes[i] === 1) bytes[i] = 0xff;
  return bytes;
}

test("RUNPATH or NEEDED with invalid UTF-8 never matches a packaged path spelled with U+FFFD", async () => {
  const directory = await root(), path = join(directory, "addon.node"), platform = { os: "linux", architecture: "amd64" } as const;
  await writeFile(path, invalidUTF8(addon(["libdep.so.1"], { runpath: "$ORIGIN/../\u0001/lib" })));
  // Lossy decoding would have recorded "$ORIGIN/../�/lib"; fatal decoding records nothing.
  expect(await inspectELF(path, platform)).toEqual({ path, architecture: "amd64", needed: ["libdep.so.1"] });
  await writeFile(path, invalidUTF8(addon(["libdep\u0001.so"], { runpath: "$ORIGIN/../lib" })));
  const binary = (await inspectELF(path, platform))!;
  // NEEDED keeps main's lossy decoding, so the name carries U+FFFD; it is never resolved through RUNPATH.
  expect(binary.needed).toEqual(["libdep�.so"]);
  const { base, packaged, file } = trees();
  file(packaged, "app/node_modules/pkg/lib/libdep�.so");
  expect(baseCapabilities(base, {}, "/app", [{ ...binary, path: "app/node_modules/pkg/build/addon.node" }], packaged).missingFromBase.map((item) => item.name)).toEqual(["libdep�.so"]);
});

test("a vendored build keeps the warning when RUNPATH bytes are invalid UTF-8, even beside a U+FFFD directory", async () => {
  const directory = await root(), source = join(directory, "source"), base = await baseLayout(join(directory, "base")), pkg = "node_modules/.pnpm/@scope+a@1.0.0/node_modules/@scope/a";
  const file = async (path: string, content: string | Buffer) => { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), content); };
  await file("package.json", JSON.stringify({ name: "runpath-invalid", dependencies: { "@scope/a": "1.0.0" }, bunko: { mode: "source", depsSource: "vendored", entrypoint: "server.js" } }));
  await file("server.js", 'console.log("ok");\n');
  await file(`${pkg}/package.json`, JSON.stringify({ name: "@scope/a", version: "1.0.0" }));
  await file(`${pkg}/lib/a.node`, invalidUTF8(addon(["libdep.so.1"], { runpath: "$ORIGIN/../\u0001" })));
  await file(`${pkg}/�/libdep.so.1`, "companion placeholder\n");
  await mkdir(join(source, "node_modules/@scope"), { recursive: true });
  await symlink("../.pnpm/@scope+a@1.0.0/node_modules/@scope/a", join(source, "node_modules/@scope/a"));
  const logs: string[] = [];
  const result = await build({ path: source, baseLayout: base, push: false, gitMetadata: false, registryCache: false, cacheDir: join(directory, "cache"), output: join(directory, "image"), log: (message) => logs.push(message) });
  expect(result.images[0]!.native.find((item) => item.path.endsWith("/a.node"))!.runpath).toBeUndefined();
  expect(result.images[0]!.baseCapabilities!.missingFromBase.map((item) => item.name)).toEqual(["libdep.so.1"]);
  expect(logs.join("")).toContain(`BUNKO_MISSING_BASE_LIBRARY: base lacks libdep.so.1, required by app/${pkg}/lib/a.node`);
});

test("multi-platform builds resolve per-architecture companions in the deps layer and libraries in the app layer, cold and on cache hits", async () => {
  const directory = await root(), source = join(directory, "source"), store = "node_modules/.pnpm";
  const file = async (path: string, content: string | Buffer) => { await mkdir(dirname(join(source, path)), { recursive: true }); await writeFile(join(source, path), content); };
  const amd64: Platform = { os: "linux", architecture: "amd64" }, arm64: Platform = { os: "linux", architecture: "arm64" };
  const variants = [{ platform: amd64, cpu: "x64", machine: 62 }, { platform: arm64, cpu: "arm64", machine: 183 }] as const;
  await file("package.json", JSON.stringify({ name: "runpath-multi", dependencies: { "@scope/a": "1.0.0" }, bunko: { mode: "source", depsSource: "vendored", entrypoint: "server.js" } }));
  await file("server.js", 'console.log("ok");\n');
  await file(`${store}/@scope+a@1.0.0/node_modules/@scope/a/package.json`, JSON.stringify({ name: "@scope/a", version: "1.0.0", optionalDependencies: Object.fromEntries(variants.map(({ cpu }) => [`@scope/a-linux-${cpu}`, "1.0.0"])) }));
  await mkdir(join(source, "node_modules/@scope"), { recursive: true });
  await symlink("../.pnpm/@scope+a@1.0.0/node_modules/@scope/a", join(source, "node_modules/@scope/a"));
  for (const { cpu, machine } of variants) {
    const companion = `${store}/@scope+a-linux-${cpu}@1.0.0/node_modules/@scope/a-linux-${cpu}`, library = `${store}/@scope+libdep-linux-${cpu}@1.0.0/node_modules/@scope/libdep-linux-${cpu}`;
    await file(`${companion}/package.json`, JSON.stringify({ name: `@scope/a-linux-${cpu}`, version: "1.0.0", os: ["linux"], cpu: [cpu], dependencies: { [`@scope/libdep-linux-${cpu}`]: "1.0.0" } }));
    // One RUNPATH reaches a per-architecture sibling package (deps layer), the other a first-party directory (app layer).
    await file(`${companion}/lib/a.node`, addon([`libdep-${cpu}.so.1`, `libapp-${cpu}.so.1`, "libabsent.so.2"], { runpath: `$ORIGIN/../../libdep-linux-${cpu}/lib:/app/native/${cpu}` }, [], machine));
    // Ambiguous search metadata is not consulted: the build still succeeds and its requirement keeps the advisory.
    await file(`${companion}/lib/ambiguous.node`, addon([`libdep-${cpu}.so.1`], { runpath: `$ORIGIN/../../libdep-linux-${cpu}/lib` }, [[29, "/opt/other"]], machine));
    await file(`${library}/package.json`, JSON.stringify({ name: `@scope/libdep-linux-${cpu}`, version: "1.0.0", os: ["linux"], cpu: [cpu] }));
    await file(`${library}/lib/libdep-${cpu}.so.1`, addon([], {}, [], machine));
    await symlink(`../../../@scope+libdep-linux-${cpu}@1.0.0/node_modules/@scope/libdep-linux-${cpu}`, join(source, `${companion}/../libdep-linux-${cpu}`));
    await symlink(`../../../@scope+a-linux-${cpu}@1.0.0/node_modules/@scope/a-linux-${cpu}`, join(source, `${store}/@scope+a@1.0.0/node_modules/@scope/a-linux-${cpu}`));
    await file(`native/${cpu}/libapp-${cpu}.so.1`, "first-party library placeholder\n");
  }
  const base = await baseLayout(join(directory, "base")), arm = await baseLayout(join(directory, "arm"), arm64);
  const index = JSON.parse(await readFile(join(base, "index.json"), "utf8")) as ImageIndex;
  const selected = await resolveBase(new LayoutSource(arm), arm64, new BlobStore(join(directory, "arm-store")));
  for (const d of [selected.descriptor, selected.manifest.config, ...selected.manifest.layers]) await new BlobStore(base).copyFrom(new BlobStore(arm), d);
  index.manifests.push({ ...selected.descriptor, platform: arm64 }); await writeFile(join(base, "index.json"), canonicalJSON(index));
  for (const name of ["cold", "warm"]) {
    const logs: string[] = [];
    const result = await build({ path: source, baseLayout: base, platform: "linux/amd64,linux/arm64", push: false, gitMetadata: false, registryCache: false, cacheDir: join(directory, "cache"), output: join(directory, name), log: (message) => logs.push(message) });
    expect(result.cache.filter((event) => event.kind === "deps").map((event) => event.status)).toEqual(name === "warm" ? ["local", "local"] : ["miss", "miss"]);
    for (const [index, { cpu, platform }] of variants.entries()) {
      const image = result.images[index]!, addonPath = `app/${store}/@scope+a-linux-${cpu}@1.0.0/node_modules/@scope/a-linux-${cpu}/lib`;
      expect(image.platform.architecture).toBe(platform.architecture);
      expect(image.baseCapabilities!.requirements.filter((item) => item.requiredBy.endsWith("/a.node")).map((item) => [item.name, item.status, (item as { resolvedPath?: string }).resolvedPath])).toEqual([
        ["libabsent.so.2", "missing-from-base", undefined],
        [`libapp-${cpu}.so.1`, "provided-by-application", `/app/native/${cpu}/libapp-${cpu}.so.1`],
        [`libdep-${cpu}.so.1`, "provided-by-application", `/app/${store}/@scope+a-linux-${cpu}@1.0.0/node_modules/@scope/libdep-linux-${cpu}/lib/libdep-${cpu}.so.1`],
      ]);
      expect(image.native.find((item) => item.path === `${addonPath}/ambiguous.node`)).toEqual({ path: `${addonPath}/ambiguous.node`, architecture: platform.architecture, needed: [`libdep-${cpu}.so.1`] });
      expect(image.baseCapabilities!.missingFromBase.map((item) => [item.name, item.requiredBy])).toEqual([["libabsent.so.2", `${addonPath}/a.node`], [`libdep-${cpu}.so.1`, `${addonPath}/ambiguous.node`]]);
    }
    const warnings = logs.join("").split("\n").filter((line) => line.startsWith("BUNKO_MISSING_BASE_LIBRARY")).map((line) => line.split(";")[0]);
    expect(warnings.sort()).toEqual(variants.flatMap(({ cpu }) => {
      const at = `app/${store}/@scope+a-linux-${cpu}@1.0.0/node_modules/@scope/a-linux-${cpu}/lib`;
      return [`BUNKO_MISSING_BASE_LIBRARY: base lacks libabsent.so.2, required by ${at}/a.node`, `BUNKO_MISSING_BASE_LIBRARY: base lacks libdep-${cpu}.so.1, required by ${at}/ambiguous.node`];
    }).sort());
  }
});
