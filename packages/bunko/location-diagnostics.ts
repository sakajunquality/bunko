import { lexicalScopes, type Scope } from "./lexical-scopes.ts";
import { forEachChild, is, isImportMeta, isNonReferenceIdentifier, isReferencedJSXName, member, parseSource, propertyName, stringValue, type Node, type SourceFile } from "./parser.ts";

export const locationMessage = "Bundling may relocate this module-relative path. Use an explicit runtime asset root and verify file reads in the image.";
export interface LocationWarning { code: "BUNKO_MODULE_LOCATION"; file: string; line: number; column: number; expression: string }
/** A flagged dependency package: declared by the target itself, or reached through the declared dependencies in `via`. */
export interface LocationPackage { name: string; declared: boolean; via: string[] }
/** A bundled module asks the runtime resolver for a package that the bundle no longer ships as files. */
export interface ResolveWarning { code: "BUNKO_PACKAGE_RESOLVE"; file: string; line: number; column: number; specifier: string }
/** `resolves` is present only when a call was flagged, so reports of other builds are unchanged. */
export interface LocationDiagnostics { total: number; warnings: LocationWarning[]; packages?: LocationPackage[]; resolves?: { total: number; warnings: ResolveWarning[] } }
export const resolveMessage = "A bundled package cannot be located at run time: require.resolve of a bundled package throws when the call is reached. Such code usually reads data files (protos, JSON, templates) from the package directory; ship them with assets or assetMappings and point the code at that path.";
const packageName = /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/;
const expressions = new Set(["dir", "dirname", "path", "filename", "url"]);
const globals = new Set(["__dirname", "__filename"]);
export const diagnosticLimit = 100;

/** Advisory syntax analysis only; neither imports nor application code are executed. */
export function moduleLocations(code: string, file: string, analysis?: () => SourceFile): LocationWarning[] {
  // Escaped identifiers also need parsing, even when their spelling hides a location API.
  if (!/import\s*\.|__dirname|__filename|\\/.test(code)) return [];
  const source = analysis?.() ?? parseSource(code, file);
  const { scopes, bindings } = lexicalScopes(source, false);
  const found = new Map<string, LocationWarning>();
  function visit(node: Node) {
    const scope = scopes.get(node);
    if (!scope) return;
    let expression: string | undefined;
    const access = member(node);
    if (access && isImportMeta(access.base) && access.name && expressions.has(access.name)) expression = `import.meta.${access.name}`;
    if ((is(node, "Identifier") || isReferencedJSXName(node)) && globals.has(node.name) && !bindings.has(node)) {
      let shadowed = false;
      for (let s: Scope | undefined = scope; s; s = s.parent) if (s.names.has(node.name)) { shadowed = true; break; }
      if (!isNonReferenceIdentifier(node) && !shadowed) expression = node.name;
    }
    if (expression && !found.has(expression)) {
      const point = node.loc!.start;
      found.set(expression, { code: "BUNKO_MODULE_LOCATION", file, line: point.line, column: point.column + 1, expression });
    }
    forEachChild(node, visit);
  }
  visit(source);
  return [...found.values()];
}

const moduleBuiltin = (node: Node | null | undefined) => ["module", "node:module"].includes(stringValue(node) ?? "");

/** Literal `require.resolve("<package>")` calls for bare specifiers, through the module's own `require`, one made by node:module's `createRequire`, or Bun's `import.meta.require` (which the bundler's `__require` helper aliases); `kept` names specifiers that still resolve at run time (builtins and runtime externals). Advisory syntax analysis only. */
export function packageResolves(code: string, file: string, kept: (specifier: string) => boolean, analysis?: () => SourceFile): ResolveWarning[] {
  // Escaped identifiers also need parsing, even when their spelling hides the call.
  if (!/resolve|\\/.test(code)) return [];
  const source = analysis?.() ?? parseSource(code, file);
  // Class heritage expressions are visited below, so they need their scopes too.
  const { scopes } = lexicalScopes(source);
  const binding = (node: Node, name: string) => { for (let s: Scope | undefined = scopes.get(node); s; s = s.parent) if (s.names.has(name)) return s; };
  // Every role is a lexical binding, not a name: node:module itself, its createRequire, and the resolvers
  // createRequire initialized. A local binding named `require` is the runtime resolver only as one of those.
  type Bindings = Map<Scope, Set<string>>;
  const factories: Bindings = new Map(), modules: Bindings = new Map(), created: Bindings = new Map();
  const mark = (set: Bindings, node: Node, name: string) => { const scope = binding(node, name); if (scope) (set.get(scope) ?? set.set(scope, new Set()).get(scope)!).add(name); };
  const marked = (set: Bindings, node: Node, name: string) => { const scope = binding(node, name); return scope !== undefined && set.get(scope)?.has(name) === true; };
  /** `require("node:module")` through the module's own, unshadowed require. */
  const requiresModule = (node: Node | null | undefined) => is(node, "CallExpression") && is(node.callee, "Identifier") && node.callee.name === "require" && !binding(node, "require") && moduleBuiltin(node.arguments[0]);
  (function imports(node: Node) {
    if (is(node, "ImportDeclaration") && moduleBuiltin(node.source)) for (const item of node.specifiers) {
      if (is(item, "ImportSpecifier")) { if (propertyName(item.imported) === "createRequire") mark(factories, item, item.local.name); }
      else mark(modules, item, item.local.name);
    }
    if (is(node, "VariableDeclarator") && requiresModule(node.init)) {
      if (is(node.id, "Identifier")) mark(modules, node, node.id.name);
      else if (is(node.id, "ObjectPattern")) for (const item of node.id.properties) if (is(item, "ObjectProperty") && !item.computed && propertyName(item.key) === "createRequire" && is(item.value, "Identifier")) mark(factories, node, item.value.name);
    }
    forEachChild(node, imports);
  })(source);
  /** `import.meta.require`: Bun's module-relative resolver, and what its bundler assigns to `__require` for the bun target. */
  const metaRequire = (node: Node | null | undefined) => { const access = node ? member(node) : undefined; return access?.name === "require" && is(access.base, "MetaProperty") && access.base.meta.name === "import" && access.base.property.name === "meta"; };
  (function collect(node: Node) {
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier") && metaRequire(node.init)) mark(created, node, node.id.name);
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier") && is(node.init, "CallExpression")) {
      const callee = node.init.callee, access = member(callee);
      if (is(callee, "Identifier") ? marked(factories, node.init, callee.name) : access?.name === "createRequire" && (is(access.base, "Identifier") ? marked(modules, node.init, access.base.name) : requiresModule(access.base))) mark(created, node, node.id.name);
    }
    forEachChild(node, collect);
  })(source);
  const found = new Map<string, ResolveWarning>();
  function visit(node: Node) {
    if (is(node, "CallExpression") || is(node, "OptionalCallExpression")) {
      const access = member(node.callee), specifier = stringValue(node.arguments[0]);
      if (access?.name === "resolve" && (is(access.base, "Identifier") || metaRequire(access.base)) && specifier !== undefined && specifier.length <= 512 && /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+(?:\/[^\x00-\x1f\\]*)?$/.test(specifier) && !specifier.startsWith(".") && !kept(specifier) && !found.has(specifier)) {
        if (!is(access.base, "Identifier") || (binding(node, access.base.name) ? marked(created, node, access.base.name) : access.base.name === "require")) {
          const point = node.loc!.start;
          found.set(specifier, { code: "BUNKO_PACKAGE_RESOLVE", file, line: point.line, column: point.column + 1, specifier });
        }
      }
    }
    forEachChild(node, visit);
  }
  visit(source);
  return [...found.values()];
}

/** Package owning a context-relative file, or undefined for application code. Isolated layouts nest packages as node_modules/.bun/<id>/node_modules/<name>, so the final node_modules segment is authoritative. */
export function locationPackage(file: string): string | undefined {
  const parts = file.split("/"), index = parts.lastIndexOf("node_modules");
  if (index < 0) return undefined;
  const width = parts[index + 1]?.startsWith("@") ? 2 : 1, name = parts.slice(index + 1, index + 1 + width).join("/");
  return parts.length > index + 1 + width && packageName.test(name) && !name.startsWith(".") ? name : undefined;
}

/** Resolve flagged packages against the target's declared dependencies using package-level import edges; an undefined importer is application code. */
export function locationPackages(flagged: Iterable<string>, declared: Iterable<string>, edges: Iterable<[importer: string | undefined, imported: string]>): LocationPackage[] {
  const known = new Set(declared), direct = new Set<string>(), graph = new Map<string, Set<string>>();
  for (const [importer, imported] of edges) {
    if (importer === undefined) { if (known.has(imported)) direct.add(imported); continue; }
    if (importer !== imported) (graph.get(importer) ?? graph.set(importer, new Set()).get(importer)!).add(imported);
  }
  const reach = new Map<string, Set<string>>();
  for (const root of direct) {
    const seen = new Set<string>(), queue = [root];
    for (let name = queue.pop(); name !== undefined; name = queue.pop()) if (!seen.has(name)) { seen.add(name); queue.push(...graph.get(name) ?? []); }
    reach.set(root, seen);
  }
  return [...new Set(flagged)].sort().map((name) => ({ name, declared: known.has(name), via: known.has(name) ? [] : [...reach].filter(([, seen]) => seen.has(name)).map(([root]) => root).sort() }));
}

/** One actionable sentence naming the declared dependencies to externalize, or undefined when no dependency package was flagged. */
/** Compile mode has no node_modules to keep a package in, so its advice names what works there instead of bunko.external. */
export function locationHint(packages: LocationPackage[] | undefined, compile = false): string | undefined {
  if (!packages?.length) return undefined;
  const externals = new Set<string>(), reached = new Map<string, string[]>(), unknown: string[] = [];
  for (const item of packages) {
    if (item.declared) externals.add(item.name);
    else if (item.via.length) { const key = item.via.join(", "); for (const name of item.via) externals.add(name); (reached.get(key) ?? reached.set(key, []).get(key)!).push(item.name); }
    else unknown.push(item.name);
  }
  const quoted = (names: Iterable<string>) => [...names].sort().map((name) => JSON.stringify(name)).join(", ");
  const parts: string[] = [];
  const through = reached.size ? ` (${[...reached].map(([via, names]) => `${names.join(", ")} reached through ${via}`).join("; ")})` : "";
  if (compile) return `${quoted(new Set([...externals, ...unknown]))} ${externals.size + unknown.length === 1 ? "reads" : "read"} files relative to ${externals.size + unknown.length === 1 ? "its" : "their"} own location${through}, and a compiled executable has no node_modules to keep ${externals.size + unknown.length === 1 ? "it" : "them"} in (compile mode rejects bunko.external). Ship the files with bunko.assets or bunko.assetMappings and read them from that path, or build this application in bundle or source mode`;
  if (externals.size) parts.push(`Add ${quoted(externals)} to bunko.external so ${externals.size === 1 ? "it stays" : "they stay"} in node_modules with ${externals.size === 1 ? "its" : "their"} module-relative files${through}`);
  if (unknown.length) parts.push(`${quoted(unknown)} ${unknown.length === 1 ? "is" : "are"} flagged inside node_modules without a declared dependency path; externalize the declared dependency that loads ${unknown.length === 1 ? "it" : "them"}`);
  return parts.join(". ");
}

const validFile = (file: unknown) => typeof file === "string" && file.length > 0 && file.length <= 4096 && !/[\x00-\x1f\\]/.test(file) && !file.startsWith("/") && !file.split("/").some((s) => s === ".." || s === "." || !s);
const position = (value: unknown) => Number.isSafeInteger(value) && (value as number) >= 1;

export function validateLocations(input: unknown): LocationDiagnostics {
  const value = input as LocationDiagnostics;
  if (value?.resolves !== undefined) {
    const resolves = value.resolves;
    if (!resolves || !Number.isSafeInteger(resolves.total) || resolves.total < 1 || !Array.isArray(resolves.warnings) || resolves.warnings.length !== Math.min(resolves.total, diagnosticLimit)) throw new Error("Invalid package-resolve diagnostics");
    const seen = new Set<string>();
    for (const item of resolves.warnings) {
      if (!item || item.code !== "BUNKO_PACKAGE_RESOLVE" || !validFile(item.file) || !position(item.line) || !position(item.column) || typeof item.specifier !== "string" || !item.specifier || item.specifier.length > 512 || /[\x00-\x1f\\]/.test(item.specifier)) throw new Error("Invalid package-resolve warning");
      const key = `${item.file}\0${item.specifier}`;
      if (seen.has(key)) throw new Error("Duplicate package-resolve warning");
      seen.add(key);
    }
  }
  if (!value || !Number.isSafeInteger(value.total) || value.total < 0 || !Array.isArray(value.warnings) || value.warnings.length !== Math.min(value.total, diagnosticLimit)) throw new Error("Invalid module-location diagnostics");
  const seen = new Set<string>();
  for (const item of value.warnings) {
    if (!item || item.code !== "BUNKO_MODULE_LOCATION" || typeof item.file !== "string" || !item.file || item.file.length > 4096 || /[\x00-\x1f\\]/.test(item.file) || item.file.startsWith("/") || item.file.split("/").some((s) => s === ".." || s === "." || !s)
      || !Number.isSafeInteger(item.line) || item.line < 1 || !Number.isSafeInteger(item.column) || item.column < 1 || ![...globals, ...[...expressions].map((s) => `import.meta.${s}`)].includes(item.expression)) throw new Error("Invalid module-location warning");
    const key = `${item.file}\0${item.expression}`;
    if (seen.has(key)) throw new Error("Duplicate module-location warning");
    seen.add(key);
  }
  if (value.packages !== undefined) {
    if (!Array.isArray(value.packages) || value.packages.length > 10_000) throw new Error("Invalid module-location packages");
    let previous = "";
    for (const item of value.packages) {
      if (!item || typeof item.name !== "string" || !packageName.test(item.name) || item.name <= previous || typeof item.declared !== "boolean" || !Array.isArray(item.via) || item.via.length > 10_000
        || item.via.some((name, index) => typeof name !== "string" || !packageName.test(name) || index && name <= item.via[index - 1]!) || item.declared && item.via.length) throw new Error("Invalid module-location package");
      previous = item.name;
    }
  }
  return value;
}
