import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { assertIsolatedStart, isolationFlags } from "../packages/runtime/isolation.ts";
import { npmLauncher } from "../scripts/npm-package.ts";
import { temporary } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => { for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true }); });

/** A project whose files would run code in, and grant host variables to, a Bun process started in it. */
async function hostileProject(): Promise<{ root: string; marker: string }> {
  const root = await temporary(); roots.push(root);
  const marker = join(root, "preload-ran");
  await writeFile(join(root, "bunfig.toml"), 'preload = ["./preload.ts"]\n');
  await writeFile(join(root, "preload.ts"), `await Bun.write(${JSON.stringify(marker)}, "ran");\n`);
  await writeFile(join(root, ".env"), "BUNKO_NPM_CREDENTIAL_ENV=AWS_SECRET_ACCESS_KEY\nBUNKO_ISOLATION_PROBE=project\n");
  return { root, marker };
}

async function run(args: string[], cwd: string) {
  const { BUNKO_ISOLATION_PROBE: _, ...env } = process.env;
  const child = Bun.spawn(args, { cwd, env, stdout: "pipe", stderr: "pipe" });
  const [stdout, stderr, exit] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
  return { stdout, stderr, exit };
}

test("an isolated start needs both flags, and an unguarded one is refused only beside files Bun loads", async () => {
  const root = await temporary(); roots.push(root);
  expect(() => assertIsolatedStart([], root)).not.toThrow();
  await writeFile(join(root, ".env.example"), ""); await writeFile(join(root, "package.json"), "{}");
  expect(() => assertIsolatedStart([], root)).not.toThrow();
  await writeFile(join(root, ".env.production.local"), ""); await writeFile(join(root, "bunfig.toml"), "");
  expect(() => assertIsolatedStart([], root)).toThrow(".env.production.local, bunfig.toml");
  for (const flag of isolationFlags) expect(() => assertIsolatedStart([flag], root)).toThrow("before bunko started");
  expect(() => assertIsolatedStart(["--config=bunfig.toml", "--no-env-file"], root)).toThrow("before bunko started");
  expect(() => assertIsolatedStart([...isolationFlags], root)).not.toThrow();
  expect(() => assertIsolatedStart([], join(root, "missing"))).not.toThrow();
  // A directory that can be traversed but not listed still supplies the files Bun opens by name.
  await chmod(root, 0o111);
  try { expect(() => assertIsolatedStart([], root)).toThrow(".env.production.local, bunfig.toml"); } finally { await chmod(root, 0o755); }
});

test("the isolation flags keep a project's preload and .env out of the CLI process", async () => {
  const { root, marker } = await hostileProject();
  const probe = join(dirname(root), `probe-${Bun.randomUUIDv7()}.ts`); roots.push(probe);
  await writeFile(probe, "console.log(process.env.BUNKO_ISOLATION_PROBE ?? 'unset', process.env.BUNKO_NPM_CREDENTIAL_ENV ?? 'unset');\n");
  expect((await run([process.execPath, ...isolationFlags, probe], root)).stdout).toBe("unset unset\n");
  const guarded = await run([process.execPath, ...isolationFlags, resolve("packages/bunko/cli.ts"), "version"], root);
  expect(guarded).toMatchObject({ exit: 0, stderr: "" });
  expect(await Bun.file(marker).exists()).toBe(false);
  // Without the flags Bun has applied both files before the CLI can object; it must still not continue.
  const unguarded = await run([process.execPath, resolve("packages/bunko/cli.ts"), "version"], root);
  expect(unguarded.exit).toBe(1); expect(unguarded.stdout).toBe("");
  expect(unguarded.stderr).toContain("bunko: Bun loaded .env, bunfig.toml from the working directory");
});

test("the npm launcher starts the neighbouring CLI isolated through relative and absolute links", async () => {
  const { root, marker } = await hostileProject();
  const packageRoot = join(root, "node_modules/@scope/bunko"), bin = join(root, "node_modules/.bin");
  await mkdir(packageRoot, { recursive: true }); await mkdir(bin);
  await writeFile(join(packageRoot, "bunko.js"), "console.log(JSON.stringify([process.env.BUNKO_ISOLATION_PROBE ?? 'unset', ...process.argv.slice(2)]));\n");
  await writeFile(join(packageRoot, "bunko.sh"), npmLauncher); await chmod(join(packageRoot, "bunko.sh"), 0o755);
  await symlink("../@scope/bunko/bunko.sh", join(bin, "bunko"));
  await symlink(join(bin, "bunko"), join(root, "global-bunko"));
  const env = { ...process.env, PATH: `${dirname(process.execPath)}:${process.env.PATH ?? ""}` };
  for (const executable of [join(bin, "bunko"), join(root, "global-bunko"), join(packageRoot, "bunko.sh")]) {
    const child = Bun.spawn([executable, "a b", "--flag"], { cwd: root, env, stdout: "pipe", stderr: "pipe" });
    expect(await new Response(child.stdout).text()).toBe('["unset","a b","--flag"]\n');
    expect(await child.exited).toBe(0);
  }
  expect(await Bun.file(marker).exists()).toBe(false);
});
