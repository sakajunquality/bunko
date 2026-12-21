import { afterEach, expect, test } from "bun:test";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { nativeRequireHint } from "../packages/bunko/toolchain.ts";
import { temporary } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((path) => rm(path, { recursive: true, force: true }))); });
const message = "This require() expression will not be bundled because the argument is not a string literal";

test("a computed require() inside a native package names the package and the options its mode allows", async () => {
  const root = await temporary(); roots.push(root);
  const add = async (path: string, manifest: object, files: string[] = []) => {
    await mkdir(join(root, path), { recursive: true }); await writeFile(join(root, path, "package.json"), JSON.stringify(manifest));
    for (const file of files) { await mkdir(join(root, path, file, ".."), { recursive: true }); await writeFile(join(root, path, file), ""); }
  };
  // A loader package with platform-suffixed optional dependencies, one that ships its binary, and a plain package.
  await add("node_modules/@napi-rs/canvas", { name: "@napi-rs/canvas", optionalDependencies: { "@napi-rs/canvas-linux-x64-gnu": "1.0.0" } }, ["js-binding.js"]);
  await add("node_modules/.bun/addon@1.0.0/node_modules/addon", { name: "addon" }, ["index.js", "build/Release/addon.node"]);
  await add("node_modules/plain", { name: "plain", optionalDependencies: { helper: "1.0.0" } }, ["index.js"]);
  const canvas = { name: "BuildMessage", message, file: join(root, "node_modules/@napi-rs/canvas/js-binding.js") };
  const addon = { name: "BuildMessage", message, file: "node_modules/.bun/addon@1.0.0/node_modules/addon/index.js" };
  expect(await nativeRequireHint([canvas], root, "compile", ["@napi-rs/canvas"])).toBe('"@napi-rs/canvas" loads its native addon through a computed require(), which compile mode cannot package. Replace it with a stub through build.alias, or use bundle mode with the package in bunko.external, or source mode');
  expect(await nativeRequireHint([canvas, addon, canvas], root, "bundle", ["addon", "@napi-rs/canvas"])).toBe('"@napi-rs/canvas", "addon" load their native addon through a computed require(). Add them to bunko.external so the package stays in node_modules, or replace them with a stub through build.alias');
  // bunko.external takes declared dependencies only, so a transitive native package points at what loads it.
  expect(await nativeRequireHint([addon], root, "bundle", ["@napi-rs/canvas"])).toBe('"addon" loads its native addon through a computed require(). Add the declared dependency that loads it to bunko.external so the package stays in node_modules, or replace it with a stub through build.alias');
  expect(await nativeRequireHint([addon], root, "compile")).toBe('"addon" loads its native addon through a computed require(), which compile mode cannot package. Replace it with a stub through build.alias, or use bundle mode with the declared dependency that loads it in bunko.external, or source mode');
  // Other packages, application code, other errors and paths outside the input keep Bun's message alone.
  for (const entry of [{ ...canvas, file: join(root, "node_modules/plain/index.js") }, { ...canvas, file: join(root, "src/server.ts") }, { ...canvas, message: "Unexpected token" }, { name: "BuildMessage", message }, { ...canvas, file: "/elsewhere/node_modules/addon/index.js" }])
    expect(await nativeRequireHint([entry], root, "compile")).toBeUndefined();
});
