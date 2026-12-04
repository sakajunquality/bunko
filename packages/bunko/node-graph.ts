import { createReadStream } from "node:fs";
import { link, mkdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { dirname, join, posix, relative, resolve } from "node:path";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { extract } from "tar-stream";
import { invocationSignal, mkdtemp } from "../runtime/invocation.ts";
import type { BlobStore } from "../oci/blob-store.ts";
import { decodeLayer } from "../oci/decode.ts";
import type { BaseImage, Layer } from "../oci/types.ts";
import { applyLayers, layerPath } from "./runtime-layer.ts";
import { rejectBunRuntime } from "./node-syntax.ts";
import { rejectMacroSyntax } from "./syntax.ts";

/** Node's CommonJS loader runs a file without an extension (a `bin` script, `require("./lib/cli")`, a package `main`)
 * as JavaScript, so a reachable one is parsed like `.js`. A trailing dot (`x.`) is no extension either: Node's
 * `path.extname` returns `.`, which has no registered loader and falls back to `.js`. Other extensions stay unparsed assets. */
const extensionlessModule = (path: string) => ["", "."].includes(posix.extname(path));
/** Whether a loaded file is parsed as JavaScript, by the name Node loads it under. */
const parsed = (path: string) => extensionlessModule(path) || /\.[cm]?[jt]sx?$/.test(path);

async function bounded(stream: Readable, limit: number, name: string): Promise<Buffer> {
  const chunks: Buffer[] = []; let length = 0;
  for await (const chunk of stream) { const bytes = Buffer.from(chunk); length += bytes.length; if (length > limit) throw new Error(`Node graph source exceeds static validation limit: ${name}`); chunks.push(bytes); }
  return Buffer.concat(chunks);
}

/** Inspect the reachable Node graph of the actual packaged layers, including cache hits.
 * No package code, install scripts, or macros execute; output is discarded. */
export async function checkNodeLayers(store: BlobStore, base: BaseImage, layers: Layer[], entries: string[], temporary: string, limit = 64 * 1024 * 1024): Promise<void> {
  const directory = await mkdtemp(join(temporary, "node-graph-")), root = join(directory, "image");
  const captures = new Map<string, string>(), scans = new Map<number, Promise<Map<string, string | undefined>>>();
  try {
    const input = { ...base, manifest: { ...base.manifest, layers: layers.map((layer) => layer.descriptor) }, config: { ...base.config, rootfs: { type: "layers" as const, diff_ids: layers.map((layer) => layer.diffId) } } };
    const tree = await applyLayers(store, input, directory, async (index, path, node, stream) => {
      if (!stream || node.type !== "file" || !/\.(?:[cm]?[jt]sx?|json)$/.test(path)) return;
      if (node.size > limit) throw new Error("Node graph source exceeds static validation limit");
      const file = join(directory, `input-${captures.size}`);
      await writeFile(file, await bounded(stream, limit, path)); captures.set(`${index}:${path}`, file);
    });
    const hardlinkTarget = (path: string) => { const node = tree.get(path); return node?.type === "link" && node.link ? posix.resolve("/", node.link).slice(1) : path; };
    /** Regular files whose bytes may be parsed but were not captured above: extensionless files, and the sources of
     * hardlinks that Node loads under a parsed name. Grouped by the layer that supplies the final bytes. */
    let pending: Map<number, Set<string>> | undefined;
    const wanted = () => pending ??= (() => {
      const result = new Map<number, Set<string>>();
      for (const [path, node] of tree) {
        if (node.type !== "file" && node.type !== "link" || !parsed(path)) continue;
        const source = hardlinkTarget(path), file = tree.get(source);
        if (file?.type !== "file" || file.layer === undefined || captures.has(`${file.layer}:${source}`)) continue;
        result.set(file.layer, (result.get(file.layer) ?? new Set()).add(source));
      }
      return result;
    })();
    /** Packages ship many extensionless files (licenses, native executables) that are never loaded, so no layer is read
     * again until the resolver reaches one of its files. Then one traversal extracts every wanted file of that layer;
     * concurrent loads share it. An over-limit file is recorded as undefined and fails only when it is reached. */
    const layerFiles = (index: number) => {
      let scan = scans.get(index);
      if (!scan) scans.set(index, scan = (async () => {
        const layer = layers[index]; if (!layer) throw new Error("Node graph input has no source layer");
        const archive = join(directory, `layer-${index}.tar`), files = new Map<string, string | undefined>(), paths = wanted().get(index) ?? new Set();
        await decodeLayer(store, layer.descriptor, layer.diffId, archive);
        try {
          const tar = extract(); let count = 0;
          tar.on("entry", (header, stream, next) => {
            const body = stream as unknown as Readable, path = layerPath(header.name);
            // A later duplicate entry in the same layer replaces an earlier one, as in applyLayers.
            (async () => {
              if (!paths.has(path) || (header.type ?? "file") !== "file") return;
              if ((header.size ?? 0) > limit) { files.set(path, undefined); return; }
              const file = join(directory, `layer-${index}-${count++}`);
              await writeFile(file, await bounded(body, limit, path)); files.set(path, file);
            })().then(async () => { if (!body.readableEnded) for await (const chunk of body) void chunk; next(); }, (error) => { body.destroy(error as Error); tar.destroy(error as Error); });
          });
          await pipeline(createReadStream(archive), tar, { signal: invocationSignal() });
        } finally { await rm(archive, { force: true }); }
        return files;
      })());
      return scan;
    };
    /** Bytes Node would load for a packaged path: a hardlink's are its source file's. */
    const contents = async (path: string): Promise<string> => {
      const source = hardlinkTarget(path), node = tree.get(source);
      if (node?.type !== "file" || node.layer === undefined) throw new Error(`Node graph input is not a packaged file: ${path}`);
      const captured = captures.get(`${node.layer}:${source}`);
      if (captured) return readFile(captured, "utf8");
      if (node.size > limit) throw new Error(`Node graph source exceeds static validation limit: ${path}`);
      const files = await layerFiles(node.layer);
      if (!files.has(source)) throw new Error(`Node graph input is missing from its layer: ${path}`);
      const file = files.get(source); if (!file) throw new Error(`Node graph source exceeds static validation limit: ${path}`);
      return readFile(file, "utf8");
    };
    await mkdir(root);
    // Write regular files before creating links, and never traverse image links on the host.
    for (const [path, node] of tree) {
      let parent = posix.dirname(path);
      while (parent !== ".") {
        if (tree.get(parent)?.type !== "directory") throw new Error("Node graph input has a non-directory ancestor");
        parent = posix.dirname(parent);
      }
      const target = join(root, path);
      if (node.type === "directory") await mkdir(target, { recursive: true });
      else if (node.type === "file") {
        await mkdir(dirname(target), { recursive: true });
        const captured = captures.get(`${node.layer}:${path}`);
        // Unknown data types need only exist for resolution; no executable loader is assigned.
        await writeFile(target, captured ? await readFile(captured) : "");
      }
    }
    for (const [path, node] of tree) if (node.type === "symlink" || node.type === "link") {
      if (!node.link || /[\\\x00-\x1f]/.test(node.link)) throw new Error("Invalid Node graph link");
      const target = posix.resolve("/", node.type === "link" ? "/" : posix.dirname(path), node.link);
      await mkdir(dirname(join(root, path)), { recursive: true });
      // Node loads a hardlink under its own name, so it is staged as one and classified by that name; content identity
      // follows the final tree's source path, not a lower layer's inode.
      if (node.type === "link" && tree.get(target.slice(1))?.type === "file") { await link(join(root, target), join(root, path)); continue; }
      await symlink(relative(dirname(join(root, path)), join(root, target)) || ".", join(root, path));
    }
    const canonical = await realpath(root);
    const result = await Bun.build({
      entrypoints: entries.map((path) => join(root, path)), target: "node", format: "esm", throw: false,
      packages: "bundle", env: "disable", plugins: [{ name: "node-runtime-graph", setup(builder) {
        builder.onResolve({ filter: /\.node$/ }, (args) => ({ path: args.path, external: true }));
        builder.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
          const path = await realpath(args.path), local = relative(canonical, path);
          if (local === ".." || local.startsWith("../") || resolve(canonical, local) !== path) throw new Error("Node graph escaped packaged inputs");
          if (!parsed(local)) return { contents: await readFile(path), loader: args.loader };
          const code = await contents(local);
          if (!extensionlessModule(local) && !/\.[cm]?js$/.test(local)) throw new Error("Node source mode does not support TypeScript/JSX imports; prebuild to JavaScript");
          rejectMacroSyntax(code, local);
          rejectBunRuntime(code, local, undefined, true);
          return { contents: code, loader: "js" };
        });
      } }],
    });
    if (!result.success) throw new Error(`Node runtime graph validation failed: ${result.logs.map((log) => log.message).join("; ")}`);
  } finally { await rm(directory, { recursive: true, force: true }); }
}
