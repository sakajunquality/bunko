/**
 * Run sharp from a vendored pnpm tree in nonroot, read-only, no-network Node containers.
 *
 * The application is `test/fixtures/vendored-native`: its pnpm-lock.yaml pins sharp, its transitive dependencies and
 * the `@img/sharp-linux-*` / `@img/sharp-libvips-linux-*` glibc prebuilds for x64 and arm64 (selected by
 * `supportedArchitectures` in pnpm-workspace.yaml) with integrity hashes, and is installed with --frozen-lockfile.
 * Needs network access: npm fetches the pinned pnpm, which downloads the locked packages from the public npm registry
 * with install scripts disabled, and bunko pulls the digest-pinned Node base from Docker Hub. npm must be on PATH.
 * npm and pnpm run with a minimal environment: HOME, XDG config/data/cache/state directories, npm user and global
 * config (both empty files), cache and pnpm store all live in one temporary directory, so no user, global or
 * inherited npm/pnpm configuration or credentials are read. Docker is needed to run the images; set
 * BUNKO_SMOKE_SKIP_DOCKER=1 to stop after the build and report assertions. BUNKO_CLI selects a bundled CLI
 * (default: the source CLI). Removes only its temporary directory and the image tags it loaded.
 * `bun test/vendored-native-smoke.ts --update-lock` regenerates the fixture lockfile with the same isolation and exits.
 */
import { randomUUID } from "node:crypto";
import { copyFile, cp, mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { exportDockerArchive } from "../packages/oci/archive.ts";
import { command } from "./command.ts";

const fixture = resolve(import.meta.dir, "fixtures/vendored-native"), pnpm = "pnpm@10.34.9";
const manifest = JSON.parse(await readFile(join(fixture, "package.json"), "utf8")), base: string = manifest.bunko.base, sharp: string = manifest.dependencies.sharp;
const arch: Record<string, string> = { amd64: "x64", arm64: "arm64" };
const platforms = (process.env.BUNKO_SMOKE_PLATFORMS ?? "linux/amd64,linux/arm64").split(",");
for (const platform of platforms) if (!/^linux\/(?:amd64|arm64)$/.test(platform)) throw new Error(`Unsupported smoke platform ${platform}; use linux/amd64 or linux/arm64`);
const updateLock = process.argv.includes("--update-lock"), skipDocker = process.env.BUNKO_SMOKE_SKIP_DOCKER === "1";
const cli = [process.execPath, resolve(process.env.BUNKO_CLI ?? "packages/bunko/cli.ts")];
const root = await mkdtemp(join(tmpdir(), "bunko-vendored-native-smoke-")), tags: string[] = [], records = [];

/** Runs a child with only the given environment and returns stdout and stderr; a nonzero exit is an error. */
async function run(args: string[], cwd: string, env: Record<string, string>) {
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, code] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  if (code !== 0) throw new Error(`${args.slice(0, 3).join(" ")} failed (${code}): ${stderr || stdout}`);
  return { stdout, stderr };
}

try {
  const app = join(root, "app"), home = join(root, "home"), xdg = join(root, "xdg");
  await cp(fixture, app, { recursive: true, filter: (path) => !path.split("/").includes("node_modules") });
  if (updateLock) await rm(join(app, "pnpm-lock.yaml"), { force: true });
  for (const directory of [home, ...["config", "data", "cache", "state"].map((name) => join(xdg, name))]) await mkdir(directory, { recursive: true });
  await writeFile(join(root, "npmrc"), ""); await writeFile(join(root, "global-npmrc"), "");
  // Only PATH is inherited. pnpm reads npm user/global rc files, its own rc under XDG_CONFIG_HOME (or HOME on macOS)
  // and npm_config_*/pnpm_config_* variables; each points into the temporary directory or is not set.
  const env = { PATH: process.env.PATH ?? "", HOME: home, XDG_CONFIG_HOME: join(xdg, "config"), XDG_DATA_HOME: join(xdg, "data"), XDG_CACHE_HOME: join(xdg, "cache"), XDG_STATE_HOME: join(xdg, "state"),
    npm_config_userconfig: join(root, "npmrc"), npm_config_globalconfig: join(root, "global-npmrc"), npm_config_cache: join(root, "npm-cache"),
    npm_config_registry: "https://registry.npmjs.org/", npm_config_ignore_scripts: "true", npm_config_store_dir: join(root, "pnpm-store"), npm_config_update_notifier: "false" };
  await run(["npm", "exec", "--yes", `--package=${pnpm}`, "--", "pnpm", "install", "--prod", "--ignore-scripts", updateLock ? "--no-frozen-lockfile" : "--frozen-lockfile", "--config.confirmModulesPurge=false"], app, env);
  if (updateLock) {
    const lock = await readFile(join(app, "pnpm-lock.yaml"), "utf8");
    if (/^\s+resolution: \{(?![^}]*integrity: )/m.test(lock) || /tarball:/.test(lock)) throw new Error("Generated lockfile has a resolution without integrity or a non-default tarball URL");
    await copyFile(join(app, "pnpm-lock.yaml"), join(fixture, "pnpm-lock.yaml"));
    console.error(`Updated ${join(fixture, "pnpm-lock.yaml")}`);
  } else {
    const store = join(app, "node_modules/.pnpm");
    for (const cpu of ["x64", "arm64"]) for (const name of [`sharp-linux-${cpu}@${sharp}`, `sharp-libvips-linux-${cpu}@`]) {
      const prefix = `@img+${name}`;
      if (!(await readdir(store)).some((entry) => entry.startsWith(prefix))) throw new Error(`pnpm did not install ${prefix}; supportedArchitectures was not applied`);
    }
    const layout = join(root, "image"), report = join(root, "report.json");
    const { stderr: log } = await run([...cli, "build", app, "--platform", platforms.join(","), "--oci-layout", layout, "--push=false", "--git-metadata=false", "--no-local-cache", "--report", report], resolve("."), { ...process.env as Record<string, string> });
    if (/BUNKO_MISSING_BASE_LIBRARY: base lacks libvips-cpp/.test(log)) throw new Error(`libvips-cpp was reported missing from the base instead of provided by the application:\n${log}`);
    const result = JSON.parse(await readFile(report, "utf8"));
    if (result.depsSource !== "vendored") throw new Error("Report does not mark the vendored dependency source");
    for (const platform of platforms) {
      const architecture = platform.split("/")[1]!, cpu = arch[architecture]!, other = cpu === "x64" ? "arm64" : "x64", id = `vendored-native-${architecture}`;
      const image = result.images.find((item: any) => item.platform.os === "linux" && item.platform.architecture === architecture);
      if (!image) throw new Error(`Report has no image for ${platform}`);
      const native = image.vendored?.nativeRequired, companions = [`@img/sharp-libvips-linux-${cpu}`, `@img/sharp-linux-${cpu}`];
      if (native?.status !== "resolved" || JSON.stringify(native.declared) !== JSON.stringify(["sharp"]) || !native.instances.length) throw new Error(`nativeRequired was not resolved for ${platform}: ${JSON.stringify(native)}`);
      for (const instance of native.instances) if (JSON.stringify([...instance.resolved].sort()) !== JSON.stringify(companions)) throw new Error(`sharp at ${instance.path} resolved ${JSON.stringify(instance.resolved)} for ${platform}, expected ${JSON.stringify(companions)}`);
      const omitted = new Set(image.vendored.omittedPackages.map((item: { name: string }) => item.name));
      if (companions.some((name) => omitted.has(name)) || !omitted.has(`@img/sharp-linux-${other}`) || !omitted.has(`@img/sharp-libvips-linux-${other}`)) throw new Error(`Unexpected platform filter for ${platform}: ${JSON.stringify([...omitted])}`);
      const vips = image.baseCapabilities.requirements.filter((item: { name: string }) => item.name.startsWith("libvips-cpp.so"));
      if (!vips.length || vips.some((item: { status: string }) => item.status !== "provided-by-application")) throw new Error(`libvips-cpp is not provided by the application for ${platform}: ${JSON.stringify(vips)}`);
      if (skipDocker) { records.push({ platform, digest: image.manifest.digest, nativeRequired: native, libvips: vips }); console.error(`Built ${id}; Docker execution skipped`); continue; }

      const tag = `bunko.local/vendored-native-validation:${randomUUID()}`, archive = join(root, `${id}.tar`);
      await exportDockerArchive(new BlobStore(layout), image.manifest, archive, tag, 0); await command(["docker", "load", "--input", archive]); tags.push(tag);
      const user = JSON.parse(await command(["docker", "image", "inspect", tag]))[0].Config.User;
      const actual = JSON.parse(await command(["docker", "run", "--rm", "--platform", platform, "--pull=never", "--network=none", "--read-only", "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=64", "--memory=512m", tag]));
      if (user !== "65532:65532" || actual.uid !== 65532 || actual.arch !== cpu || actual.width !== 16 || actual.height !== 12 || actual.format !== "png") throw new Error(`sharp acceptance failed on ${platform}: ${JSON.stringify({ user, actual })}`);
      records.push({ platform, digest: image.manifest.digest, nativeRequired: native, libvips: vips, actual }); console.error(`Passed ${id}`);
    }
    console.log(JSON.stringify({ status: skipDocker ? "built" : "passed", base, sharp, records }, null, 2));
  }
} finally { for (const tag of tags) await command(["docker", "image", "rm", tag]).catch(() => {}); await rm(root, { recursive: true, force: true }); }
