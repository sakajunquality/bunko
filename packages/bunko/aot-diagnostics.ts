import { diagnosticLimit } from "./location-diagnostics.ts";

/** One warning from Bun's ahead-of-time compiler; positions refer to the bundled JavaScript it compiled, relative to the output directory. */
export interface AotWarning { code: string; message: string; file?: string; line?: number; column?: number }
/** `counts` covers every warning by compiler code; `warnings` keeps the first `diagnosticLimit` in compiler order. */
export interface AotDiagnostics { total: number; counts: Record<string, number>; warnings: AotWarning[] }

const codePattern = /^TS\d{1,9}$/, messageLimit = 1024;

/** Extracts `warn: TS<n>: <message>` records and their `at <file>:<line>:<column>` line. Source excerpts are dropped: a minified bundle is one very long line. */
export function parseAotWarnings(stderr: string, roots: string[]): AotDiagnostics {
  const diagnostics: AotDiagnostics = { total: 0, counts: {}, warnings: [] };
  const lines = stderr.split("\n");
  for (let index = 0; index < lines.length; index++) {
    const match = /^warn: (TS\d{1,9}): (.*)$/.exec(lines[index]!.replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
    if (!match) continue;
    const warning: AotWarning = { code: match[1]!, message: match[2]!.replace(/[\x00-\x1f]/g, " ").slice(0, messageLimit) };
    const at = /^\s+at (.+):(\d{1,9}):(\d{1,9})$/.exec((lines[index + 1] ?? "").replace(/\x1b\[[0-9;]*m/g, "").trimEnd());
    // Only a path inside the output directory is recorded: the directory itself is a random build location.
    const root = at ? roots.find((root) => at[1]!.startsWith(`${root}/`)) : undefined;
    if (at && root !== undefined && validFile(at[1]!.slice(root.length + 1))) Object.assign(warning, { file: at[1]!.slice(root.length + 1), line: Number(at[2]), column: Number(at[3]) });
    diagnostics.total++;
    diagnostics.counts[warning.code] = (diagnostics.counts[warning.code] ?? 0) + 1;
    if (diagnostics.warnings.length < diagnosticLimit) diagnostics.warnings.push(warning);
  }
  diagnostics.counts = Object.fromEntries(Object.entries(diagnostics.counts).sort(([a], [b]) => a < b ? -1 : 1));
  return diagnostics;
}

const validFile = (file: unknown) => typeof file === "string" && file.length > 0 && file.length <= 4096 && !/[\x00-\x1f\\]/.test(file) && !file.startsWith("/") && !file.split("/").some((s) => s === ".." || s === "." || !s);

/** `27 × TS100058, 1 × TS100064`, in code order. */
export function aotSummary(diagnostics: AotDiagnostics): string {
  return Object.entries(diagnostics.counts).map(([code, count]) => `${count} × ${code}`).join(", ");
}

/** Codes that fail the build under `build.aotWarnings`: every reported code for "error", the listed ones otherwise. */
export function aotFailures(diagnostics: AotDiagnostics | undefined, policy: "warn" | "error" | string[]): string[] {
  if (!diagnostics || policy === "warn") return [];
  return Object.keys(diagnostics.counts).filter((code) => policy === "error" || policy.includes(code));
}

/** Cache records are untrusted input and are held to the bounds the parser produces. */
export function validateAotDiagnostics(input: unknown): AotDiagnostics {
  const value = input as AotDiagnostics;
  if (!value || typeof value !== "object" || !Number.isSafeInteger(value.total) || value.total < 0 || !Array.isArray(value.warnings) || value.warnings.length !== Math.min(value.total, diagnosticLimit) || !value.counts || typeof value.counts !== "object" || Array.isArray(value.counts)) throw new Error("Invalid AOT diagnostics");
  let sum = 0;
  for (const [code, count] of Object.entries(value.counts)) {
    if (!codePattern.test(code) || !Number.isSafeInteger(count) || count < 1) throw new Error("Invalid AOT diagnostics");
    sum += count;
  }
  if (sum !== value.total) throw new Error("Invalid AOT diagnostics");
  for (const item of value.warnings) {
    if (!item || typeof item.code !== "string" || !Object.hasOwn(value.counts, item.code) || typeof item.message !== "string" || item.message.length > messageLimit || /[\x00-\x1f]/.test(item.message)) throw new Error("Invalid AOT warning");
    if (item.file === undefined ? item.line !== undefined || item.column !== undefined : !validFile(item.file) || !Number.isSafeInteger(item.line) || item.line! < 1 || !Number.isSafeInteger(item.column) || item.column! < 1) throw new Error("Invalid AOT warning");
  }
  return value;
}
