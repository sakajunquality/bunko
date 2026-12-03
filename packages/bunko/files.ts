import { throwIfCancelled } from "../runtime/invocation.ts";
import { assertNoSourcePrivateKey, gitSourceIgnore } from "./source-policy.ts";
import { filesystemMetadata, omittedSourceName, sourceIgnore } from "./ignore.ts";
import { createHash } from "node:crypto";
import { chmod, copyFile, lstat, mkdir, readdir, readFile, readlink, open } from "node:fs/promises";
import type { Stats } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { canonicalJSON, sha256 } from "../oci/digest.ts";
import { archivePath, type TarEntry } from "../oci/tar.ts";
import type { Digest } from "../oci/types.ts";
import type { SyntaxCache } from "./syntax-cache.ts";
import { rejectMacroSyntax } from "./syntax.ts";
import { assertNoDependencyPrivateKey, dependencyPath, vendoredInstallInputs, type VendoredCapture } from "./vendored.ts";

export const OUTPUT_DIRECTORY = ".bunko-build";

/** What lstat found where a regular file or directory was required, so an error says why a path cannot be packaged. */
function entryKind(info: Stats): string {
  if (info.isSymbolicLink()) return "symlink";
  if (info.isSocket()) return "socket";
  if (info.isFIFO()) return "FIFO";
  if (info.isBlockDevice()) return "block device";
  if (info.isCharacterDevice()) return "character device";
  return "special file";
}

export async function rejectMacros(file: string, name: string, cache?: SyntaxCache): Promise<void> {
  if (cache) return cache.check(file, name);
  const code = await readFile(file, "utf8");
  rejectMacroSyntax(code, name);
}

export async function hashFile(path: string): Promise<Digest> {
  const hash = createHash("sha256"), file = await open(path, "r");
  try {
    const buffer = Buffer.allocUnsafe(256 * 1024);
    let offset = 0;
    while (true) {
      const { bytesRead } = await file.read(buffer, 0, buffer.length, offset);
      if (!bytesRead) break;
      hash.update(buffer.subarray(0, bytesRead)); offset += bytesRead;
    }
    return `sha256:${hash.digest("hex")}`;
  } finally { await file.close(); }
}

/**
 * inspectOnly applies the same selection and validation without copying or producing a reusable content digest.
 * `vendored` switches to the vendored dependency capture: node_modules is kept (gitignore does not apply
 * below it), links there are recorded and resolved, the root bun.lock and bunfig.toml are not inputs, and the capture is bounded.
 */
export async function snapshot(source: string, destination: string, excluded: string[] = [], syntax?: SyntaxCache, strictAssetRoots: string[] = [], required: string[] = [], assetExclusions: string[] = [], sourceMode = false, explicitAssets = new Set<string>(), inspectOnly = false, vendored?: VendoredCapture): Promise<Digest> {
  const ignored = await sourceIgnore(source);
  const gitIgnored = sourceMode ? gitSourceIgnore(source) : undefined;
  const assetParents = new Set<string>();
  for (const asset of explicitAssets) for (let parent = posix.dirname(asset); parent !== "."; parent = posix.dirname(parent)) assetParents.add(parent);
  const records: { path: string; type: string; digest?: Digest; executable?: boolean }[] = [];
  const names = new Map<string, string>();
  const exclude = excluded.map((p) => resolve(p));
  /** `hidden`: inside a Git-ignored first-party directory, where a vendored capture keeps only node_modules segments. */
  async function walk(path: string, hidden = false) {
    throwIfCancelled();
    const current = join(source, path);
    if (filesystemMetadata(path)) {
      const input = required.find((item) => item === path || item.startsWith(`${path}/`));
      if (input) throw new Error(`Excluded required source input: ${input}`);
      return;
    }
    // Vendored dependencies never install, so the root install inputs are neither read nor part of the capture:
    // bunfig.toml may carry registry credentials in its install settings, and nothing validates it in this mode.
    if (vendored && vendoredInstallInputs.includes(path)) return;
    if (assetExclusions.some((excluded) => current === excluded || current.startsWith(`${excluded}/`))) {
      if (!required.some((input) => input === path || input.startsWith(`${path}/`))) return;
    }
    if (path && ignored(path)) {
      const input = required.find((item) => item === path || item.startsWith(`${path}/`));
      if (input) throw new Error(`Ignored required input: ${input}`);
      if (strictAssetRoots.some((root) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`))) throw new Error(`Ignored required asset: ${path}`);
      return;
    }
    const strictAsset = strictAssetRoots.some((root) => path === root || path.startsWith(`${root}/`));
    if (exclude.some((p) => current === p || current.startsWith(`${p}/`))) {
      const input = required.find((item) => item === path || item.startsWith(`${path}/`));
      if (sourceMode && input) throw new Error(`Output/cache exclusion overlaps required source input: ${input}`);
      if (strictAsset) throw new Error(`Output/cache exclusion overlaps bunkodata: ${path}`);
      return;
    }
    const name = path.split("/").at(-1)!;
    const dependency = Boolean(vendored) && dependencyPath(path);
    if (omittedSourceName(name) && !(vendored && name === "node_modules")) {
      if (strictAsset) throw new Error(`Excluded source name inside bunkodata: ${path}`);
      const input = required.find((item) => item === path || item.startsWith(`${path}/`));
      if (input && (sourceMode || explicitAssets.has(path) || assetParents.has(path))) throw new Error(`Excluded required source input: ${input}; credential and internal output/cache paths cannot be packaged`);
      return;
    }
    // Ignored first-party entries are not packaged, so only directories are entered, looking for node_modules.
    if (hidden && !dependency) {
      if ((await lstat(current)).isDirectory()) for (const child of (await readdir(current)).sort()) await walk(`${path}/${child}`, true);
      return;
    }
    if (path) {
      archivePath(path);
      if (names.has(path.toLowerCase())) throw new Error(`Case-colliding source path: ${path}`);
      names.set(path.toLowerCase(), path);
      // Ancestors entered only to find node_modules were never recorded; they are packaged as parents of these dependencies.
      if (hidden && dependency) for (let parent = posix.dirname(path); parent !== "."; parent = posix.dirname(parent)) {
        const known = names.get(parent.toLowerCase());
        if (known !== undefined && known !== parent) throw new Error(`Case-colliding source path: ${parent}`);
        names.set(parent.toLowerCase(), parent);
      }
    }
    const info = await lstat(current);
    if (path && !dependency && !explicitAssets.has(path) && !(info.isDirectory() && assetParents.has(path)) && await gitIgnored?.(path, info.isDirectory())) {
      const input = required.find((item) => item === path || item.startsWith(`${path}/`));
      if (input) throw new Error(`Git-ignored required source input: ${input}`);
      if (strictAssetRoots.some((root) => path === root || path.startsWith(`${root}/`) || root.startsWith(`${path}/`))) throw new Error(`Git-ignored required asset: ${path}`);
      // Ignored first-party output such as .next can hold a traced node_modules tree; its files stay excluded, its dependencies do not.
      if (vendored && info.isDirectory()) for (const child of (await readdir(current)).sort()) await walk(`${path}/${child}`, true);
      return;
    }
    if (info.isSymbolicLink()) {
      if (!dependency) throw new Error(`Source symlinks are not supported${vendored ? " outside node_modules" : ""}: ${path}`);
      vendored!.add(path, { type: "symlink", link: await readlink(current) });
      return;
    }
    if (info.isDirectory()) {
      if (!inspectOnly) await mkdir(join(destination, path), { recursive: true });
      if (path) records.push({ path, type: "directory" });
      if (path) vendored?.add(path, { type: "directory" });
      for (const child of (await readdir(current)).sort()) await walk(path ? `${path}/${child}` : child);
    } else if (info.isFile()) {
      const copied = inspectOnly ? current : join(destination, path);
      // The bound is enforced from the lstat size before anything is copied, so one oversized file cannot fill scratch space.
      vendored?.reserve(info.size);
      if (!inspectOnly) await copyFile(current, copied);
      if (vendored && !inspectOnly && (await lstat(copied)).size !== info.size) throw new Error(`Vendored input changed while it was captured: ${path}; do not modify the input tree during a build`);
      if (sourceMode) await (dependency ? assertNoDependencyPrivateKey : assertNoSourcePrivateKey)(copied, path);
      if (!inspectOnly) await chmod(copied, info.mode & 0o111 ? 0o755 : 0o644);
      // Hashing reads the whole file, which is what copying it costs a build: an input that
      // stats but cannot be read fails an inspection exactly as it fails the copy, and the
      // records an inspection returns then describe the same content as the snapshot's.
      const digest = await hashFile(copied);
      records.push({ path, type: "file", digest, executable: Boolean(info.mode & 0o111) });
      vendored?.add(path, { type: "file", digest, executable: Boolean(info.mode & 0o111), size: info.size });
    } else throw new Error(`Unsupported source file type: ${path} (${entryKind(info)})`);
  }
  await walk("");
  if (!vendored) return sha256(canonicalJSON(records));
  await vendored.resolve(source);
  return sha256(canonicalJSON({ format: "vendored-snapshot-v1", records: vendored.records() }));
}

/** `rule` names the configuration rule that selected a path, so an entry that cannot be packaged says which rule reached it. */
export async function fileEntries(root: string, prefix: string, selected?: Set<string>, rule?: (path: string) => string | undefined): Promise<TarEntry[]> {
  const entries: TarEntry[] = [];
  async function walk(path: string) {
    throwIfCancelled();
    const file = join(root, path);
    const info = await lstat(file);
    if (info.isDirectory()) {
      if (path && (!selected || selected.has(path))) entries.push({ type: "directory", path: `${prefix}/${path}` });
      for (const name of (await readdir(file)).sort()) await walk(path ? `${path}/${name}` : name);
    } else if (info.isFile()) {
      if (!selected || selected.has(path)) entries.push({ type: "file", path: `${prefix}/${path}`, source: file, size: info.size, executable: Boolean(info.mode & 0o111) });
    } else {
      const selector = rule?.(path);
      throw new Error(`Unsupported output file type: ${path} (${entryKind(info)})${selector ? ` selected by ${selector}` : ""}`);
    }
  }
  await walk("");
  return entries;
}

export async function assetEntries(root: string, patterns: string[], prefix: string, allowEmpty = false): Promise<TarEntry[]> {
  if (!patterns.length) return [];
  const selected = new Set<string>();
  const rules = new Map<string, string>();
  for (const pattern of patterns) {
    const matches = await Array.fromAsync(new Bun.Glob(pattern).scan({ cwd: root, onlyFiles: false, dot: true, followSymlinks: false }));
    if (!matches.length && !allowEmpty) throw new Error(`Asset pattern matched no files: ${pattern}`);
    for (const match of matches) {
      if (match === OUTPUT_DIRECTORY || match.startsWith(`${OUTPUT_DIRECTORY}/`)) throw new Error("Assets cannot include the build output directory");
      const path = relative(root, resolve(root, match));
      archivePath(path);
      selected.add(path);
      if (!rules.has(path)) rules.set(path, `asset pattern ${pattern}`);
      if ((await lstat(join(root, path))).isDirectory()) {
        for await (const child of new Bun.Glob("**/*").scan({ cwd: join(root, path), onlyFiles: false, dot: true, followSymlinks: false })) {
          selected.add(`${path}/${child}`);
          if (!rules.has(`${path}/${child}`)) rules.set(`${path}/${child}`, `asset pattern ${pattern}`);
        }
      }
    }
  }
  return fileEntries(root, prefix, selected, (path) => rules.get(path));
}

export function assertNoLayerCollision(groups: TarEntry[][]): void {
  const paths = new Map<string, TarEntry["type"]>();
  const caseNames = new Map<string, string>();
  function add(path: string, type: TarEntry["type"]) {
    const lower = path.toLowerCase(), previous = paths.get(path);
    if (caseNames.has(lower) && caseNames.get(lower) !== path) throw new Error(`Case-colliding layer path: ${path}`);
    if (previous && (previous !== "directory" || type !== "directory")) throw new Error(`Assets overlap application output or file/directory collision: ${path}`);
    paths.set(path, type);
    caseNames.set(lower, path);
  }
  for (const group of groups) for (const entry of group) {
    archivePath(entry.path);
    add(entry.path, entry.type);
    // Record implicit parents so either insertion order catches collisions.
    for (let parent = posix.dirname(entry.path); parent !== "."; parent = posix.dirname(parent)) add(parent, "directory");
  }
}
