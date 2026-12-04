/**
 * Bounds on native metadata, in UTF-8 bytes, shared by the ELF parser, cache-record validation and check-base report input.
 * - `dynamicTags` and `stringTable` restate the PT_DYNAMIC (1 MiB) and string-table (16 MiB) caps the parser already
 *   enforced, so they also bound what a parsed binary can record: NEEDED count and name length are not otherwise limited.
 * - `name` and `path` (PATH_MAX) bound check-base report input and recorded paths.
 * - Real addons carry one RUNPATH of a few hundred bytes. `runpathEntries`, `runpathEntry` and `runpathBytes` leave wide
 *   headroom while bounding resolution work; a RUNPATH beyond them is advisory input only and is not recorded, so the
 *   requirement keeps its base-only status and the build proceeds as before.
 * - `lookups` caps distinct RUNPATH lookups per inspected platform at one 1,024-name x 64-entry binary's worth; beyond
 *   it, remaining requirements are not resolved and keep their base-only status.
 */
export const nativeLimits = { dynamicTags: 65_536, stringTable: 16 * 1024 * 1024, name: 4096, path: 4096, runpathEntries: 64, runpathEntry: 4096, runpathBytes: 16 * 1024, lookups: 1024 * 64 } as const;

/** A nonempty string of at most `limit` UTF-8 bytes without NUL; lengths are bytes, never UTF-16 code units. */
export function nativeString(value: unknown, limit: number = nativeLimits.name): value is string {
  return typeof value === "string" && value.length > 0 && Buffer.byteLength(value) <= limit && !value.includes("\0");
}

/** Split a raw RUNPATH/RPATH value; returns undefined when it exceeds the bounds and must not be consulted. */
export function runpathEntries(value: string): string[] | undefined {
  if (Buffer.byteLength(value) > nativeLimits.runpathBytes) return;
  const entries = value.split(":").filter(Boolean);
  return entries.length <= nativeLimits.runpathEntries && entries.every((entry) => nativeString(entry, nativeLimits.runpathEntry)) ? entries : undefined;
}

/** Cache records bypass ELF parsing; anything the parser could not have produced is rejected, which makes the record a miss. */
export function assertNativeMetadata(binary: { path?: unknown; needed?: unknown; runpath?: unknown }, label: string): void {
  if (!nativeString(binary.path, nativeLimits.path)) throw new Error(`Invalid native inventory path: ${label}`);
  // The parser can record an empty NEEDED name, as it always could; it cannot record a NUL or exceed the string table.
  if (!Array.isArray(binary.needed) || binary.needed.length > nativeLimits.dynamicTags
    || !binary.needed.every((name) => typeof name === "string" && !name.includes("\0") && Buffer.byteLength(name) <= nativeLimits.stringTable)) throw new Error(`Invalid native DT_NEEDED inventory: ${label}`);
  if (binary.runpath === undefined) return;
  // A recorded list must round-trip through the parser's split: no empty entries, no `:` inside an entry, within bounds.
  const entries = binary.runpath;
  if (!Array.isArray(entries) || !entries.length || !entries.every((entry) => typeof entry === "string") || runpathEntries(entries.join(":"))?.length !== entries.length) {
    throw new Error(`Native RUNPATH/RPATH inventory exceeds ${nativeLimits.runpathEntries} entries of at most ${nativeLimits.runpathEntry} bytes and ${nativeLimits.runpathBytes} bytes in total: ${label}`);
  }
}
