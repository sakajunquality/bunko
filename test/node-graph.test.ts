import { afterEach, expect, test } from "bun:test";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { checkNodeLayers } from "../packages/bunko/node-graph.ts";
import { BlobStore } from "../packages/oci/blob-store.ts";
import { packLayer, type TarEntry } from "../packages/oci/tar.ts";
import { media, type BaseImage, type Layer } from "../packages/oci/types.ts";
import { pack, type Header } from "tar-stream";
import { temporary } from "./helpers.ts";

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true }))); });
const file = (path: string, content: string | Uint8Array): TarEntry => ({ path, type: "file", content: typeof content === "string" ? Buffer.from(content) : content });
const bunOnly = 'module.exports = Bun.file("/data").size;\n', portable = 'module.exports = require("node:path").basename("/ok");\n';

type RawEntry = { header: Partial<Header> & { name: string }; content?: string };
/** An uncompressed layer with entries packLayer does not emit, such as hardlinks. */
async function rawLayer(store: BlobStore, entries: RawEntry[]): Promise<Layer> {
  const tar = pack(), chunks: Buffer[] = [];
  for (const { header, content } of entries) if (content === undefined) tar.entry(header); else tar.entry(header, content);
  tar.finalize();
  for await (const chunk of tar) chunks.push(Buffer.from(chunk as Uint8Array));
  const descriptor = await store.put(Buffer.concat(chunks), media.tar);
  return { kind: "app", descriptor, diffId: descriptor.digest };
}

/** Check `app/index.js` against packaged layers only; the base filesystem is not part of the Node graph. */
async function check(layers: (TarEntry[] | RawEntry[])[], limit?: number) {
  const root = await temporary(); roots.push(root);
  const store = new BlobStore(join(root, "store")), packed = [];
  for (const entries of layers) packed.push("header" in entries[0]! ? await rawLayer(store, entries as RawEntry[]) : (await packLayer(store, entries as TarEntry[], "app", 0))!);
  const base = { manifest: { layers: [] }, config: { rootfs: { type: "layers", diff_ids: [] } } } as unknown as BaseImage;
  await checkNodeLayers(store, base, packed, ["app/index.js"], root, limit);
}

test.each([
  ["a dotfile", ".settings", 'require("./.settings");'],
  ["a trailing-dot name", "lib/x.", 'require("./lib/x.");'],
  ["a bin script with a shebang", "bin/tool", 'require("./bin/tool");'],
])("a reachable extensionless module (%s) is parsed as JavaScript", async (_name, path, code) => {
  await check([[file("app/index.js", code), file(`app/${path}`, `#!/usr/bin/env node\n${portable}`)]]);
  await expect(check([[file("app/index.js", code), file(`app/${path}`, bunOnly)]])).rejects.toThrow(`Bun-only runtime API in app/${path}`);
});

test("an extensionless module reached through a symlink is read from its packaged target", async () => {
  const entries = (content: string) => [file("app/index.js", 'require("./bin/tool");'), file("app/lib/tool", content), { path: "app/bin/tool", type: "symlink", target: "../lib/tool" } as TarEntry];
  await check([entries(portable)]);
  await expect(check([entries(bunOnly)])).rejects.toThrow("Bun-only runtime API in app/lib/tool");
});

test("an ESM package main without an extension is parsed, and a later layer's bytes win", async () => {
  const dependency = (content: string) => [file("app/node_modules/esm-pkg/package.json", JSON.stringify({ name: "esm-pkg", type: "module", main: "lib/main" })), file("app/node_modules/esm-pkg/lib/main", content)];
  const app = [file("app/index.js", 'import value from "esm-pkg"; console.log(value);')];
  await check([dependency("export default 1;\n"), app]);
  await expect(check([dependency('export default Bun.file("/data");\n'), app])).rejects.toThrow("Bun-only runtime API in app/node_modules/esm-pkg/lib/main");
  await expect(check([dependency("export default 1;\n"), [...app, file("app/node_modules/esm-pkg/lib/main", 'export default Bun.file("/data");\n')]])).rejects.toThrow("Bun-only runtime API");
});

test("reachable assets with other extensions are resolved but not parsed", async () => {
  const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52]);
  await check([[file("app/index.js", 'const logo = require("./logo.png"); const data = require("./data.bin"); console.log(logo, data);'), file("app/logo.png", png), file("app/data.bin", png)]]);
});

test("an oversized extensionless file fails only when it is reachable", async () => {
  const large = file("app/vendor/engine", Buffer.alloc(256, 0x7f));
  await check([[file("app/index.js", portable), large]], 128);
  await expect(check([[file("app/index.js", 'require("./vendor/engine");'), large]], 128)).rejects.toThrow("exceeds static validation limit: app/vendor/engine");
});

test("a hardlink is classified and loaded under its own name, not its source's", async () => {
  const entries = (content: string, name = "app/bin/cli"): RawEntry[] => [
    { header: { name: "app/index.js", type: "file", mode: 0o644 }, content: `require("./${name.slice(4)}");` },
    { header: { name: "app/assets/data.png", type: "file", mode: 0o644 }, content },
    { header: { name, type: "link", linkname: "app/assets/data.png", mode: 0o755 } },
  ];
  await check([entries(portable)]);
  await expect(check([entries(bunOnly)])).rejects.toThrow("Bun-only runtime API in app/bin/cli");
  await expect(check([entries(bunOnly, "app/bin/cli.js")])).rejects.toThrow("Bun-only runtime API in app/bin/cli.js");
  // The same bytes reached under the data name stay an unparsed asset.
  await check([[...entries(bunOnly).slice(1), { header: { name: "app/index.js", type: "file", mode: 0o644 }, content: 'require("./assets/data.png");' }]]);
});

test("one layer traversal serves every reached extensionless file, and a later duplicate entry wins", async () => {
  await check([[
    { header: { name: "app/index.js", type: "file", mode: 0o644 }, content: 'require("./a"); require("./b");' },
    { header: { name: "app/a", type: "file", mode: 0o644 }, content: bunOnly },
    { header: { name: "app/b", type: "file", mode: 0o644 }, content: portable },
    { header: { name: "app/a", type: "file", mode: 0o644 }, content: portable },
  ]]);
  await expect(check([[
    { header: { name: "app/index.js", type: "file", mode: 0o644 }, content: 'require("./a"); require("./b");' },
    { header: { name: "app/a", type: "file", mode: 0o644 }, content: portable },
    { header: { name: "app/b", type: "file", mode: 0o644 }, content: portable },
    { header: { name: "app/b", type: "file", mode: 0o644 }, content: bunOnly },
  ]])).rejects.toThrow("Bun-only runtime API in app/b");
});
