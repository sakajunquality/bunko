import { workspaceFixture } from "./workspace-fixture.ts";
import { afterEach, expect, test } from "bun:test";
import { join } from "node:path";
import { readFile, rm, writeFile } from "node:fs/promises";
import { readBunfig, installConfig } from "../packages/bunko/bunfig.ts";
import { build } from "../packages/bunko/build.ts";
import { loadProject } from "../packages/bunko/config.ts";
import { dependencyInputs, dependencyPlan } from "../packages/bunko/deps.ts";
import { checkConfig } from "../packages/bunko/diagnostics.ts";
import { ignoredInstallScripts } from "../packages/bunko/install-scripts.ts";
import { selectToolchain } from "../packages/bunko/toolchain.ts";
import { baseLayout, temporary } from "./helpers.ts";
import { dependencyFixture } from "./dependency-fixture.ts";
import { imageConfig } from "../packages/oci/image.ts";
import type { ImageConfig } from "../packages/oci/types.ts";

const dirs: string[] = [];
afterEach(async () => { for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true }); });
async function dir() { const root = await temporary(); dirs.push(root); return root; }

test("install-only bunfig accepts age gates, ignores tests, and rejects other options without values", async () => {
  const root = await dir();
  await writeFile(join(root, "bunfig.toml"), '[install]\nminimumReleaseAge=86400\nminimumReleaseAgeExcludes=["@types/*"]\n[test]\npreload=["never-execute.ts"]\n');
  const policy = await readBunfig(root);
  expect(Bun.TOML.parse(installConfig(policy))).toEqual({ install: { linker: "isolated", minimumReleaseAge: 86400, minimumReleaseAgeExcludes: ["@types/*"] } });
  for (const text of ['preload=["secret-value"]', '[install]\nregistry="secret-value"', '[install]\nminimumReleaseAge=-1']) {
    await writeFile(join(root, "bunfig.toml"), text);
    let message = "";
    try { await readBunfig(root); } catch (error) { message = String(error); }
    expect(message).not.toBe(""); expect(message).not.toContain("secret-value");
  }
});

test.each(["production", "closure"])("ignored-script allowance never executes hooks (%s)", async (strategy) => {
  const root = await dir(), f = await dependencyFixture(root), base = await baseLayout(join(root, "base"));
  const pkg = join(f.cache, "fixture-msg@1.0.0@@@1/package.json");
  const original = JSON.parse(await readFile(pkg, "utf8"));
  await writeFile(pkg, JSON.stringify({ ...original, scripts: { postinstall: `touch ${JSON.stringify(join(root, "should-never-exist"))}` } }));
  const manifest = JSON.parse(await readFile(join(f.source, "package.json"), "utf8"));
  manifest.bunko.deps = { strategy };
  await writeFile(join(f.source, "package.json"), JSON.stringify(manifest));
  const options = { path: f.source, baseLayout: base, installCache: f.cache, localCache: false, gitMetadata: false };
  const rejected = await build({ ...options, output: join(root, "rejected") }).then(() => "", (error) => String(error));
  expect(rejected).toContain("Runtime package fixture-msg@1.0.0 declares install scripts (postinstall). Bunko never runs install hooks.");
  expect(rejected).toContain('"bunko": { "deps": { "allowIgnoredScripts": ["fixture-msg"] } }');
  manifest.bunko.deps.allowIgnoredScripts = ["fixture-msg"];
  await writeFile(join(f.source, "package.json"), JSON.stringify(manifest));
  await writeFile(join(f.source, "bunfig.toml"), '[install]\nminimumReleaseAge=86400\n[test]\npreload=["never-execute.ts"]\n');
  const result = await build({ ...options, output: join(root, "accepted") });
  expect(result.images[0]!.inventory.find((p) => p.name === "fixture-msg")?.ignoredInstallScripts).toEqual(["postinstall"]);
  expect(await Bun.file(join(root, "should-never-exist")).exists()).toBe(false);
  const selected = await loadProject({ path: f.source }), plan = await dependencyPlan(selected, f.source), toolchain = await selectToolchain();
  const inputs = dependencyInputs(plan, toolchain, { os: "linux", architecture: "amd64" }, `sha256:${"0".repeat(64)}`, selected);
  expect(inputs.allowIgnoredScripts).toEqual(["fixture-msg"]);
  expect(inputs.installPolicy).toEqual({ minimumReleaseAge: 86400 });
});

test("install-script rejection names every declared hook, tolerates a missing version, and quotes scoped names", () => {
  const scoped = { name: "@scope/addon", version: "2.1.0", scripts: { preinstall: "a", postinstall: "b", test: "c" } };
  let message = ""; try { ignoredInstallScripts(scoped); } catch (error) { message = String(error); }
  expect(message).toContain("Runtime package @scope/addon@2.1.0 declares install scripts (preinstall, postinstall).");
  expect(message).toContain('"allowIgnoredScripts": ["@scope/addon"]'); expect(message).toContain("docs/OPERATIONS.md");
  expect(() => ignoredInstallScripts({ name: "plain", scripts: { install: "x" } })).toThrow("Runtime package plain declares install scripts (install).");
  expect(() => ignoredInstallScripts({ scripts: { install: "x" } }, ["plain"])).toThrow("Runtime package <unnamed> declares install scripts (install). Bunko never runs install hooks. The package has no name");
  expect(ignoredInstallScripts(scoped, ["@scope/addon"])).toEqual(["preinstall", "postinstall"]);
  expect(ignoredInstallScripts({ name: "plain", scripts: { test: "x" } })).toEqual([]);
});

test("check-config reports ignored-script allowances that name no locked package", async () => {
  const root = await dir(), f = await dependencyFixture(root);
  const manifest = JSON.parse(await readFile(join(f.source, "package.json"), "utf8"));
  manifest.bunko.deps = { allowIgnoredScripts: ["fixture-msg", "fixture-mgs"] };
  await writeFile(join(f.source, "package.json"), JSON.stringify(manifest));
  expect((await checkConfig({ path: f.source })).targets[0]!.unmatchedAllowances).toEqual(["fixture-mgs"]);
  manifest.bunko.deps = { allowIgnoredScripts: ["fixture-msg"] };
  await writeFile(join(f.source, "package.json"), JSON.stringify(manifest));
  expect((await checkConfig({ path: f.source })).targets[0]!.unmatchedAllowances).toEqual([]);
});

test("label inheritance can omit base OCI identity while preserving explicit labels", () => {
  const base: ImageConfig = { os: "linux", architecture: "amd64", rootfs: { type: "layers", diff_ids: [] }, config: { Labels: { "org.opencontainers.image.title": "base", "org.opencontainers.image.source": "base-source", "vendor.key": "retained" } } };
  const result = imageConfig(base, [], { platform: { os: "linux", architecture: "amd64" }, epoch: 0, entrypoint: ["bun"], args: [], workdir: "/app", env: {}, inheritBaseOciLabels: false, labels: { "org.opencontainers.image.title": "application" } });
  expect(result.config?.Labels?.["org.opencontainers.image.title"]).toBe("application");
  expect(result.config?.Labels?.["org.opencontainers.image.source"]).toBeUndefined();
  expect(result.config?.Labels?.["vendor.key"]).toBe("retained");
});


test("opaque dependency loads require an explicit allowance while application loads stay strict", async () => {
  const root = await dir(), f = await dependencyFixture(root, false), base = await baseLayout(join(root, "base"));
  await writeFile(join(f.cache, "fixture-msg@1.0.0@@@1/index.js"), 'module.exports = name => require(name);');
  await writeFile(join(f.source, "src/server.ts"), 'import load from "fixture-msg"; console.log(load("node:path").sep);');
  const manifest = JSON.parse(await readFile(join(f.source, "package.json"), "utf8"));
  const options = { path: f.source, baseLayout: base, installCache: f.cache, localCache: false, gitMetadata: false };
  await expect(build({ ...options, output: join(root, "strict") })).rejects.toThrow(/argument is not a string literal \(node_modules\/(?:\.bun\/[^/]+\/node_modules\/)?fixture-msg\/index\.js:1:\d+\)\. A computed require\(\) is resolved at run time.*"allowUnresolved": \[""\]/);
  manifest.bunko.build = { allowUnresolved: [""] };
  await writeFile(join(f.source, "package.json"), JSON.stringify(manifest));
  await build({ ...options, output: join(root, "allowed") });
  await writeFile(join(f.source, "src/server.ts"), 'const name = process.argv[2]; require(name);');
  await expect(build({ ...options, output: join(root, "app-computed") })).rejects.toThrow("Computed require/import");
  await writeFile(join(f.source, "src/server.ts"), 'import "missing-literal-package";');
  await expect(build({ ...options, output: join(root, "missing") })).rejects.toThrow("missing-literal-package");
});


test.each(["production", "closure"])("workspace script allowances apply to resolved runtime packages (%s)", async (strategy) => {
  const root = await dir(), f = await workspaceFixture(root), base = await baseLayout(join(root, "base"));
  const pkg = join(f.cache, "fixture-msg@1.0.0@@@1/package.json");
  await writeFile(pkg, JSON.stringify({ ...JSON.parse(await readFile(pkg, "utf8")), scripts: { postinstall: `touch ${JSON.stringify(join(root, "executed"))}` } }));
  const manifest = f.manifests["services/api"]!;
  (manifest.bunko as Record<string, unknown>).deps = { strategy, allowIgnoredScripts: ["fixture-msg"] };
  await writeFile(join(f.source, "services/api/package.json"), JSON.stringify(manifest));
  const result = await build({ path: join(f.source, "services/api"), baseLayout: base, output: join(root, "out"), installCache: f.cache, localCache: false, gitMetadata: false });
  expect(result.images[0]!.inventory.find((p) => p.name === "fixture-msg" && p.version === "1.0.0")?.ignoredInstallScripts).toEqual(["postinstall"]);
  expect(await Bun.file(join(root, "executed")).exists()).toBe(false);
});

test("build subprocesses ignore parent HOME and XDG bunfig preloads", async () => {
  const root = await dir(), f = await dependencyFixture(root), base = await baseLayout(join(root, "base"));
  const marker = join(root, "executed"), preload = join(root, "preload.ts");
  await writeFile(preload, `await Bun.write(${JSON.stringify(marker)}, "unsafe");`);
  await writeFile(join(root, ".bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`);
  await writeFile(join(root, "bunfig.toml"), `preload = [${JSON.stringify(preload)}]\n`);
  const savedHome = process.env.HOME, savedXdg = process.env.XDG_CONFIG_HOME;
  try {
    process.env.HOME = root; process.env.XDG_CONFIG_HOME = root;
    await build({ path: f.source, baseLayout: base, output: join(root, "out"), installCache: f.cache, localCache: false, gitMetadata: false });
    expect(await Bun.file(marker).exists()).toBe(false);
  } finally {
    if (savedHome === undefined) delete process.env.HOME; else process.env.HOME = savedHome;
    if (savedXdg === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = savedXdg;
  }
});
