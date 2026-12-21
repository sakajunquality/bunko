import { readdirSync } from "node:fs";

/**
 * Bun reads `bunfig.toml` (including `preload`) and `.env` files from the working directory before
 * the entry module runs, and that directory is usually the project being built. Every launcher
 * passes these flags so project files can neither run code in the CLI process nor set the
 * environment that carries operator grants. Both are required: either one alone leaves the other open.
 */
export const isolationFlags = ["--no-env-file", "--config=/dev/null"] as const;

/** Files Bun loads from the working directory at startup, for any NODE_ENV. */
const ambient = new Set(["bunfig.toml", ".env", ".env.local", ...["development", "production", "test"].flatMap((mode) => [`.env.${mode}`, `.env.${mode}.local`])]);

/**
 * A start without the flags is only safe when the working directory holds nothing Bun would have
 * loaded. A preload has already run by the time this is reached, so this is not a defense against
 * it; it stops a build from continuing with an environment a project file may have written, and
 * tells the operator how to start the CLI instead.
 */
export function assertIsolatedStart(execArgv: readonly string[] = process.execArgv, directory = process.cwd()): void {
  if (isolationFlags.every((flag) => execArgv.includes(flag))) return;
  let names: string[];
  try { names = readdirSync(directory).filter((name) => ambient.has(name)).sort(); } catch { return; }
  if (names.length) throw new Error(`Bun loaded ${names.join(", ")} from the working directory before bunko started; use the bunko launcher (npm, setup Action or container), or start the CLI as: bun ${isolationFlags.join(" ")} bunko.js`);
}
