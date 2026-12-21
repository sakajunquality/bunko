import { diagnosticLimit } from "./location-diagnostics.ts";

/** One warning from Bun's ahead-of-time compiler; positions refer to the bundled JavaScript it compiled, relative to the output directory. */
export interface AotWarning { code: string; message: string; file?: string; line?: number; column?: number }
/** `counts` covers every warning by compiler code; `warnings` keeps the first `diagnosticLimit` in compiler order. */
export interface AotDiagnostics { total: number; counts: Record<string, number>; warnings: AotWarning[] }

const codePattern = /^TS\d{1,9}$/, messageLimit = 1024;

const lineLimit = 4096, tailLines = 200, plain = (line: string) => line.replace(/\x1b\[[0-9;]*m/g, "").trimEnd();

/** Incremental reader of the compiler's stderr. Bun prints a source excerpt per warning, which for a minified bundle
 * can repeat the whole program, so lines are cut at `lineLimit` while streaming and memory stays bounded.
 * `tail()` is the end of that output, with the same cut, for reporting a failed compile. */
export function aotWarningReader(roots: string[]): { push(text: string): void; finish(): AotDiagnostics; tail(): string } {
  const diagnostics: AotDiagnostics = { total: 0, counts: {}, warnings: [] }, tail: string[] = [];
  let pending = "", last: AotWarning | undefined;
  const line = (raw: string) => {
    tail.push(raw); if (tail.length > tailLines) tail.shift();
    const text = plain(raw), match = /^warn: (TS\d{1,9}): (.*)$/.exec(text);
    if (match) {
      last = { code: match[1]!, message: match[2]!.replace(/[\x00-\x1f]/g, " ").slice(0, messageLimit) };
      diagnostics.total++;
      diagnostics.counts[last.code] = (diagnostics.counts[last.code] ?? 0) + 1;
      if (diagnostics.warnings.length < diagnosticLimit) diagnostics.warnings.push(last);
      return;
    }
    // Only a path inside the output directory is recorded: the directory itself is a random build location.
    const at = last ? /^\s+at (.+):(\d{1,9}):(\d{1,9})$/.exec(text) : null, root = at ? roots.find((root) => at[1]!.startsWith(`${root}/`)) : undefined;
    if (at && root !== undefined && validFile(at[1]!.slice(root.length + 1))) Object.assign(last!, { file: at[1]!.slice(root.length + 1), line: Number(at[2]), column: Number(at[3]) });
    last = undefined;
  };
  return {
    push(text) {
      for (let start = 0; start < text.length;) {
        const end = text.indexOf("\n", start), piece = text.slice(start, end < 0 ? text.length : end);
        if (pending.length < lineLimit) pending += piece.slice(0, lineLimit - pending.length);
        if (end < 0) break;
        line(pending); pending = ""; start = end + 1;
      }
    },
    finish() {
      if (pending) { line(pending); pending = ""; }
      diagnostics.counts = Object.fromEntries(Object.entries(diagnostics.counts).sort(([a], [b]) => a < b ? -1 : 1));
      return diagnostics;
    },
    tail: () => [...tail, ...(pending ? [pending] : [])].join("\n") + "\n",
  };
}

/** Extracts `warn: TS<n>: <message>` records and their `at <file>:<line>:<column>` line; source excerpts are dropped. */
export function parseAotWarnings(stderr: string, roots: string[]): AotDiagnostics {
  const reader = aotWarningReader(roots);
  reader.push(stderr);
  return reader.finish();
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
