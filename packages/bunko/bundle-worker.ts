import { rejectBunRuntime } from "./node-syntax.ts";
import { sourceAnalysis } from "./source-analysis.ts";
import { moduleLocations, packageResolves, locationReferences, resolveReferences, diagnosticLimit, locationPackage, locationPackageDirectory, locationPackages, type LocationDiagnostics, type LocationWarning, type ResolveWarning } from "./location-diagnostics.ts";
import { readFileSync } from "node:fs";
import { readFile, realpath } from "node:fs/promises";
import { createRequire, isBuiltin } from "node:module";
import { dirname, isAbsolute, posix, relative, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";
import { rejectApplicationImports, rejectMacroSyntax } from "./syntax.ts";
import { validateInputTsconfig } from "./tsconfig.ts";

export interface WorkerOptions {
  target?: "node";
  root: string;
  contextRoot: string;
  entrypoint: string;
  entrypoints?: Record<string, string>;
  outdir: string;
  external: string[];
  allowUnresolved?: string[];
  /** Exact module specifiers replaced by project files, relative to `root`. */
  alias?: Record<string, string>;
  /** Packages whose module-relative paths and resolves are rewritten to `<packageFilesRoot>/<name>`, where the image ships their listed files. */
  packageFiles?: string[];
  /** Absolute image path of the relocated package directories. */
  packageFilesRoot?: string;
  /** Declared production dependency names of the target, used to resolve flagged dependency packages. */
  dependencies?: string[];
  /** The image ships the complete production tree (production strategy with a runtime external), so every declared dependency stays resolvable. */
  dependenciesShipped?: boolean;
  minify: boolean;
  sourcemap: "none" | "external";
  define: Record<string, string>;
}

/** Versions usable as a path segment of the relocated directory. */
export const relocatedVersion = /^[0-9A-Za-z][0-9A-Za-z.+-]{0,127}$/;

export async function guardedBuild(options: WorkerOptions) {
  const context = await realpath(options.contextRoot);
  const sources = options.entrypoints ? Object.entries(options.entrypoints).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, path]) => path) : [options.entrypoint];
  const entrypoints = await Promise.all(sources.map((path) => realpath(resolve(options.root, path))));
  const executableEntries = new Set(entrypoints);
  const seenConfigs = new Set<string>();
  const dataLoaders = new Map<string, "json" | "text" | "file" | "toml">();
  const dataImports = new Map<string, Map<string, string>>();
  // The file each data import was registered at, to compare with the file the bundler loaded for it.
  const dataTargets = new Map<string, Map<string, string>>();
  function contained(path: string): string {
    const local = relative(context, path);
    if (isAbsolute(local) || local === ".." || local.startsWith("../")) throw new Error("Build input escaped the project snapshot");
    return local;
  }
  const locations: LocationDiagnostics = { total: 0, warnings: [] };
  const resolves = { total: 0, warnings: [] as ResolveWarning[] };
  // Builtins, runtime externals and declared dependencies of a shipped production tree keep a resolvable location in the image.
  const externals = new Set([...options.external, ...(options.dependenciesShipped ? options.dependencies ?? [] : [])]);
  const kept = (specifier: string) => isBuiltin(specifier) || externals.has(specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/"));
  // Relocation only leaves builtins and runtime externals alone: a shipped production tree does not stop a listed package from moving.
  const runtimeExternal = new Set(options.external);
  const unrelocatable = (specifier: string) => isBuiltin(specifier) || runtimeExternal.has(specifier.split("/").slice(0, specifier.startsWith("@") ? 2 : 1).join("/"));
  // Aliased files are ordinary build inputs: they must exist in the snapshot and pass the same load-time validation.
  const aliases = new Map<string, string>();
  for (const [specifier, path] of Object.entries(options.alias ?? {})) {
    const target = await realpath(resolve(options.root, path)).catch(() => { throw new Error(`build.alias target ${path} for ${JSON.stringify(specifier)} is not a file in the build input`); });
    contained(target); aliases.set(specifier, target);
  }
  // Relocated packages: one image directory per installed version, so two versions of a package keep their own files.
  const relocated = new Set(options.packageFiles ?? []), relocatedRoot = options.packageFilesRoot;
  if (relocated.size && (!relocatedRoot || !posix.isAbsolute(relocatedRoot))) throw new Error("build.packageFiles requires an absolute relocation root");
  const relocatedDirectories = new Map<string, Map<string, string>>(), relocatedVersions = new Map<string, string>();
  /** The image path of a context-relative file inside a relocated package, recording that package's directory. */
  const relocate = (local: string): string | undefined => {
    const owner = locationPackageDirectory(local);
    if (!owner || !relocated.has(owner.name)) return undefined;
    let version = relocatedVersions.get(owner.directory);
    if (version === undefined) {
      try { version = (JSON.parse(readFileSync(resolve(context, owner.directory, "package.json"), "utf8")) as { version?: unknown }).version as string; } catch { /* Reported below. */ }
      if (typeof version !== "string" || !relocatedVersion.test(version)) throw new Error(`build.packageFiles: ${owner.directory}/package.json has no usable version to relocate ${JSON.stringify(owner.name)} under`);
      relocatedVersions.set(owner.directory, version);
    }
    // Installations of one version hold the same files (isolated layouts repeat a version per peer set), so the first directory in order ships.
    const installed = relocatedDirectories.get(owner.name) ?? relocatedDirectories.set(owner.name, new Map()).get(owner.name)!, previous = installed.get(version);
    if (previous === undefined || owner.directory < previous) installed.set(version, owner.directory);
    return posix.join(relocatedRoot!, `${owner.name}@${version}`, posix.relative(owner.directory, local));
  };
  const warned = new Set<string>(), flagged = new Set<string>();
  // Bun loads the target of a literal require.resolve as a module; remember who named it, to explain a target that is not JavaScript.
  const resolveCallers = new Map<string, string>();
  const validation = { parsed: 0, reused: 0, bytes: 0 };
  const result = await Bun.build({
    throw: false, entrypoints, splitting: options.entrypoints !== undefined, root: options.root,
    outdir: options.outdir, target: options.target ?? "bun", format: "esm", packages: "bundle", metafile: true,
    naming: options.target === "node" ? { entry: "[dir]/[name].mjs", chunk: "[name]-[hash].mjs", asset: "[name]-[hash].[ext]" } : "[dir]/[name].[ext]", env: "disable", allowUnresolved: options.allowUnresolved ?? [],
    external: options.external.flatMap((name) => [name, `${name}/*`]),
    minify: options.minify, sourcemap: options.sourcemap, define: options.define,
    plugins: [{ name: "bunko-input-validation", setup(builder) {
      if (aliases.size) builder.onResolve({ filter: new RegExp(`^(?:${[...aliases.keys()].map((key) => key.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&")).join("|")})$`) }, (args) => {
        const path = aliases.get(args.path);
        return path ? { path } : undefined;
      });
      builder.onLoad({ filter: /.*/, namespace: "file" }, async (args) => {
        const path = await realpath(args.path), local = contained(path);
        // Bun's onLoad default loader omits import-attribute overrides. Record
        // supported explicit file imports before returning the importer's bytes.
        const loader = dataLoaders.get(path) ?? args.loader;
        if (!loader) throw new Error("Unsupported build input loader");
        let contents: Buffer | string = await readFile(path);
        const file = local.split(sep).join("/"), image = relocated.size ? relocate(file) : undefined;
        if (["js", "jsx", "ts", "tsx"].includes(loader)) {
          const code = contents.toString("utf8");
          const analysis = sourceAnalysis(code, path);
          if (!/\.[cm]?[jt]sx?$/.test(path)) try { analysis(); } catch (error) {
            // Bun gives the JavaScript loader to any file a bundled module passes to require.resolve, whatever it holds.
            const owner = locationPackageDirectory(file), caller = resolveCallers.get(path);
            if (!caller && !owner) throw error;
            const advice = !owner ? "" : options.target === "node" ? ` Keep ${JSON.stringify(owner.name)} in bunko.external so the file stays in node_modules.`
              : ` List ${JSON.stringify(owner.name)} in build.packageFiles with ${JSON.stringify(posix.relative(owner.directory, file))} so the call returns the shipped file, or keep the package in node_modules through bunko.external in bundle mode.`;
            throw new Error(`${file} is not JavaScript, but Bun loads it as a module because ${caller ? `${caller} passes it to require.resolve()` : "bundled code passes it to require.resolve() or imports it without a data-loader attribute"}.${advice}`);
          }
          if (options.target === "node") rejectBunRuntime(code, local, analysis);
          // Relocation replaces whole expressions with string literals, after validation has read the original source.
          const edits: { start: number; end: number; text: string }[] = [], unrelocated: LocationWarning[] = [];
          if (image) for (const reference of locationReferences(code, file, analysis, true)) {
            // A literal cannot take an assignment, and later reads would lose the assigned value.
            if (reference.written) throw new Error(`build.packageFiles cannot relocate ${file}:${reference.line}:${reference.column}: the package writes ${reference.expression}`);
            // Bun resolves a load it can fold while bundling, before the relocated files exist, so the original stays and is reported.
            if (reference.loaded) { if (!unrelocated.some((item) => item.expression === reference.expression)) unrelocated.push({ code: "BUNKO_MODULE_LOCATION", file, line: reference.line, column: reference.column, expression: reference.expression }); continue; }
            const value = reference.expression.endsWith("url") ? pathToFileURL(image).href : /dir(?:name)?$/.test(reference.expression) ? posix.dirname(image) : image;
            edits.push({ start: reference.start, end: reference.end, text: `${reference.shorthand ? `${reference.expression}: ` : ""}${JSON.stringify(value)}` });
          }
          const relocatedCalls = new Set<number>();
          // Only a single-argument call through a resolver that starts at this module resolves like the lookup below.
          if (relocated.size) for (const call of resolveReferences(code, file, unrelocatable, analysis)) {
            // A loaded result must stay a runtime lookup: a literal would become a build-time import of an image path.
            if (!call.local || call.argumentCount !== 1 || call.loaded || !relocated.has(call.specifier.split("/").slice(0, call.specifier.startsWith("@") ? 2 : 1).join("/"))) continue;
            let target: string;
            // require.resolve applies the CommonJS "require" condition, which Bun.resolveSync does not.
            try { target = await realpath(createRequire(path).resolve(call.specifier)); } catch { continue; }
            const value = relocate(contained(target).split(sep).join("/"));
            if (value === undefined) continue;
            edits.push({ start: call.start, end: call.end, text: JSON.stringify(value) });
            relocatedCalls.add(call.start);
          }
          if (!warned.has(path)) {
            warned.add(path);
            // A relocated package reports only the references left in place.
            const warnings = image ? unrelocated : moduleLocations(code, file, analysis);
            const owner = warnings.length ? locationPackage(local.split(sep).join("/")) : undefined;
            if (owner) flagged.add(owner);
            locations.total += warnings.length;
            locations.warnings.push(...warnings);
            locations.warnings.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column);
            locations.warnings.length = Math.min(locations.warnings.length, diagnosticLimit);
            // Rewritten calls are excluded by position before deduplication, so a call left in place with the same specifier is still reported.
            let calls = packageResolves(code, file, kept, analysis);
            if (relocatedCalls.size) {
              const first = new Map<string, ResolveWarning>();
              for (const call of resolveReferences(code, file, kept, analysis)) if (!relocatedCalls.has(call.start) && !first.has(call.specifier)) first.set(call.specifier, { code: "BUNKO_PACKAGE_RESOLVE", file, line: call.line, column: call.column, specifier: call.specifier });
              calls = [...first.values()];
            }
            for (const call of calls) try { const target = await realpath(createRequire(path).resolve(call.specifier)); if (!resolveCallers.has(target)) resolveCallers.set(target, `${call.file}:${call.line}:${call.column}`); } catch { /* An unresolvable specifier loads nothing. */ }
            // Relative targets are not package-resolve diagnostics, but Bun loads them as modules all the same.
            for (const match of code.matchAll(/\brequire\s*\.\s*resolve\s*\(\s*(["'])(\.{1,2}\/[^"'\\\n]+)\1\s*\)/g)) {
              const target = await realpath(resolve(dirname(path), match[2]!)).catch(() => undefined), before = code.slice(0, match.index);
              if (target !== undefined && !resolveCallers.has(target)) resolveCallers.set(target, `${file}:${before.split("\n").length}:${match.index - before.lastIndexOf("\n")}`);
            }
            resolves.total += calls.length;
            resolves.warnings.push(...calls);
            resolves.warnings.sort((a, b) => a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line || a.column - b.column);
            resolves.warnings.length = Math.min(resolves.warnings.length, diagnosticLimit);
          }
          const imports = rejectMacroSyntax(code, path, analysis);
          dataImports.set(path, new Map(imports.map((item) => [item.specifier, item.loader])));
          validation.parsed++; validation.bytes += contents.length;
          for (const item of imports) {
            const where = `${file} imports ${JSON.stringify(item.specifier)} with { type: ${JSON.stringify(item.loader)} }`;
            let target: string;
            if (item.specifier.startsWith("./") || item.specifier.startsWith("../")) target = await realpath(resolve(dirname(path), item.specifier)).catch(() => { throw new Error(`Data import does not exist: ${where}`); });
            else {
              // A file inside an installed package is named the way the package is imported; anything else (absolute paths, URLs, tsconfig paths) stays rejected.
              if (!/^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+\/[^\x00-\x1f\\]+$/.test(item.specifier) || item.specifier.startsWith(".") || item.specifier.split("/").some((part) => part === "" || part === "." || part === "..") || isBuiltin(item.specifier)) throw new Error(`Data import attributes require a relative file path or a file inside a package: ${where}`);
              // A runtime external keeps the import, and its loader, for the runtime.
              if (unrelocatable(item.specifier)) continue;
              const replaced = aliases.get(item.specifier);
              try { target = replaced ?? await realpath(Bun.resolveSync(item.specifier, dirname(path))); } catch { throw new Error(`Cannot resolve data import: ${where}`); }
            }
            contained(target);
            if (executableEntries.has(target)) throw new Error("An entrypoint cannot also be a data import");
            (dataTargets.get(path) ?? dataTargets.set(path, new Map()).get(path)!).set(item.specifier, target);
            const previous = dataLoaders.get(target);
            if (previous && previous !== item.loader) throw new Error("Conflicting data loaders for the same file");
            dataLoaders.set(target, item.loader);
          }
          if (!local.split("/").includes("node_modules")) {
            rejectApplicationImports(code, path, analysis);
            await validateInputTsconfig(context, path, seenConfigs);
          }
          if (edits.length) {
            // An edit inside another replaced expression is dropped: the outer literal already covers it.
            const outer = edits.sort((a, b) => a.start - b.start || b.end - a.end).filter((edit, index, all) => !all.some((other, at) => at !== index && other.start <= edit.start && edit.end <= other.end && (other.start !== edit.start || other.end !== edit.end || at < index)));
            let rewritten = code;
            for (const edit of outer.sort((a, b) => b.start - a.start)) rewritten = rewritten.slice(0, edit.start) + edit.text + rewritten.slice(edit.end);
            contents = rewritten;
          }
        }
        return { contents, loader };
      });
    } }],
  });
  if (result.success && result.metafile) {
    const owners = new Map<string, string | undefined>(), edges: [string | undefined, string][] = [];
    // Bun 1.5 keys a module by path and import attributes: a file loaded under two attribute sets
    // appears twice, the second time as `<path> with { type: '<loader>' }`, which is not a file.
    const inputPath = async (source: string) => {
      try { return await realpath(resolve(process.cwd(), source)); } catch (error) {
        if (/ with \{ type: '[^']+' \}$/.test(source)) throw new Error("A file cannot mix data-loader and ordinary imports");
        throw error;
      }
    };
    for (const source of Object.keys(result.metafile.inputs)) { const path = await inputPath(source); owners.set(path, locationPackage(contained(path).split(sep).join("/"))); }
    for (const [source, input] of Object.entries(result.metafile.inputs)) {
      const importer = await inputPath(source);
      for (const item of input.imports) {
        const candidates = [resolve(process.cwd(), item.path), resolve(dirname(importer), item.path)];
        // Bun sometimes retains the original specifier on a reused data import.
        // This check detects loader conflicts; it is not the macro safety guard.
        try { candidates.push(await realpath(Bun.resolveSync(item.original ?? item.path, dirname(importer)))); } catch { /* Builtins and virtual imports have no file path. */ }
        const target = candidates.find((path) => dataLoaders.has(path));
        if (target && dataImports.get(importer)?.get(item.original ?? item.path) !== dataLoaders.get(target)) throw new Error("A file cannot mix data-loader and ordinary imports");
        // A package data import is registered at the file Bun's runtime conditions select; the bundler may select another (a "node" export for the Node target), which then never received the loader.
        const declared = dataImports.get(importer)?.get(item.original ?? item.path);
        const loaded = (await Promise.all(candidates.slice(0, 2).map((path) => realpath(path).catch(() => undefined)))).find((path) => path !== undefined && owners.has(path));
        const registered = dataTargets.get(importer)?.get(item.original ?? item.path);
        if (declared && registered !== undefined && loaded !== undefined && loaded !== registered) throw new Error(`Data import ${JSON.stringify(item.original ?? item.path)} in ${contained(importer).split(sep).join("/")} resolves to a different file for this build target than the one its ${JSON.stringify(declared)} loader was registered for; import the file by its path inside the package`);
        // Package-level edges explain which declared dependency loads a flagged transitive package.
        const imported = candidates.find((path) => owners.has(path));
        if (imported !== undefined && owners.get(imported) !== undefined) edges.push([owners.get(importer), owners.get(imported)!]);
      }
    }
    locations.packages = locationPackages(flagged, options.dependencies ?? [], edges);
  }
  if (resolves.total) locations.resolves = resolves;
  const ordered = <T>(entries: Iterable<[string, T]>) => [...entries].sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const packageFiles = Object.fromEntries(ordered(relocatedDirectories).map(([name, installed]) => [name, Object.fromEntries(ordered(installed))]));
  return Object.assign(result, { validation, locations, packageFiles });
}

if (import.meta.main) {
  const directory = dirname(process.argv[2]!);
  try {
    const options = JSON.parse(await readFile(process.argv[2]!, "utf8")) as WorkerOptions;
    const result = await guardedBuild(options);
    // Keep each diagnostic separate, with the class Bun assigned it, so the caller
    // can tell a resolver failure from a build error that merely mentions one.
    // The source file lets the caller name the package a bundler error comes from.
    if (!result.success) throw new AggregateError(result.logs.map((entry) => Object.assign(new Error(String(entry.message)), { name: String(entry.name || "BuildMessage"), file: typeof entry.position?.file === "string" && entry.position.file ? entry.position.file : undefined,
      line: Number.isSafeInteger(entry.position?.line) && entry.position!.line > 0 ? entry.position!.line : undefined, column: Number.isSafeInteger(entry.position?.column) && entry.position!.column > 0 ? entry.position!.column : undefined })), "Bun build failed");
    await Bun.write(resolve(directory, "meta.json"), JSON.stringify(result.metafile));
    await Bun.write(resolve(directory, "validation.json"), JSON.stringify(result.validation));
    await Bun.write(resolve(directory, "locations.json"), JSON.stringify(result.locations));
    await Bun.write(resolve(directory, "package-files.json"), JSON.stringify(result.packageFiles));
  } catch (error) {
    const diagnostics = error instanceof AggregateError
      ? (error.errors as (Error & { file?: string; line?: number; column?: number })[]).map((entry) => ({ name: entry.name, message: entry.message, ...(entry.file ? { file: entry.file } : {}), ...(entry.file && entry.line ? { line: entry.line, ...(entry.column ? { column: entry.column } : {}) } : {}) }))
      : [{ name: error instanceof Error ? error.name : "Error", message: error instanceof Error ? error.message : "Build worker failed" }];
    const message = diagnostics.map((entry) => entry.message).join("; ");
    await Bun.write(resolve(directory, "errors.json"), JSON.stringify(diagnostics));
    console.error(message);
    process.exitCode = 1;
  }
}
