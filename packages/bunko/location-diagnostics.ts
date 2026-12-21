import { lexicalScopes, type Scope } from "./lexical-scopes.ts";
import { children, forEachChild, is, isImportMeta, isNonReferenceIdentifier, isReferencedJSXName, member, parseSource, propertyName, stringValue, type Node, type SourceFile } from "./parser.ts";

export const locationMessage = "Bundling may relocate this module-relative path. Use an explicit runtime asset root and verify file reads in the image.";
export interface LocationWarning { code: "BUNKO_MODULE_LOCATION"; file: string; line: number; column: number; expression: string }
/** A flagged dependency package: declared by the target itself, or reached through the declared dependencies in `via`. */
export interface LocationPackage { name: string; declared: boolean; via: string[] }
/** A bundled module asks the runtime resolver for a package that the bundle no longer ships as files. */
export interface ResolveWarning { code: "BUNKO_PACKAGE_RESOLVE"; file: string; line: number; column: number; specifier: string }
/** `resolves` is present only when a call was flagged, so reports of other builds are unchanged. */
export interface LocationDiagnostics { total: number; warnings: LocationWarning[]; packages?: LocationPackage[]; resolves?: { total: number; warnings: ResolveWarning[] } }
export const resolveMessage = "A bundled package cannot be located at run time: require.resolve of a bundled package throws when the call is reached. Such code usually reads data files (protos, JSON, templates) from the package directory; list the package and those files in build.packageFiles, which ships them and rewrites the call to their path, or ship them with assets or assetMappings and point the code at that path.";
const packageName = /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+$/;
const expressions = new Set(["dir", "dirname", "path", "filename", "url"]);
const globals = new Set(["__dirname", "__filename"]);
export const diagnosticLimit = 100;
const wrappers = new Set(["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "TypeCastExpression"]);
/** The expression inside parentheses and type-only wrappers, which do not change what it evaluates to. */
function unwrap(node: Node | null | undefined): Node | null | undefined {
  while (node && wrappers.has(node.type)) node = (node as { expression: Node }).expression;
  return node;
}
/** The nearest ancestor that is not a transparent wrapper, and the child of it that leads to the node. */
function effectiveParent(node: Node, ancestors: Node[]): { parent?: Node; child: Node; grandparent?: Node } {
  let child = node, index = ancestors.length - 1;
  while (index >= 0 && wrappers.has(ancestors[index]!.type)) child = ancestors[index--]!;
  return { parent: ancestors[index], child, grandparent: ancestors[index - 1] };
}
/** The node is written: an assignment or update target, a loop target or part of a destructuring pattern. */
function written(node: Node, ancestors: Node[]): boolean {
  const { parent, child, grandparent } = effectiveParent(node, ancestors);
  if (is(parent, "AssignmentExpression") || is(parent, "AssignmentPattern")) return parent.left === child;
  if (is(parent, "UpdateExpression")) return parent.argument === child;
  if (is(parent, "UnaryExpression")) return parent.operator === "delete" && parent.argument === child;
  if (is(parent, "ForOfStatement") || is(parent, "ForInStatement")) return parent.left === child;
  if (is(parent, "ObjectProperty")) return parent.value === child && is(grandparent, "ObjectPattern");
  return is(parent, "ArrayPattern") || is(parent, "RestElement");
}

/** A module-location expression with its source range: what `moduleLocations` reports and `build.packageFiles` replaces with a literal. */
/** `written` marks a reference that the code assigns to rather than reads. */
/** `loaded` marks a reference inside what a `require`, `import()` or require-like call loads, which Bun may resolve while bundling. */
export interface LocationReference { start: number; end: number; line: number; column: number; expression: string; shorthand: boolean; written: boolean; loaded: boolean }

/** Every module-location reference in source order. Advisory syntax analysis only; neither imports nor application code are executed. */
/** `classHeritage` also visits `extends` expressions; relocation needs every reference, while the advisory warnings keep their established scope. */
export function locationReferences(code: string, file: string, analysis?: () => SourceFile, classHeritage = false): LocationReference[] {
  // Escaped identifiers also need parsing, even when their spelling hides a location API.
  // Comments may separate `import` from `.meta`, so any `import` needs parsing.
  if (!/import|__dirname|__filename|\\/.test(code)) return [];
  const source = analysis?.() ?? parseSource(code, file);
  const { scopes, bindings } = lexicalScopes(source, classHeritage);
  // Bindings declared from a resolver; a false match only leaves a reference unrelocated and reported.
  const binding = (node: Node, name: string) => { for (let scope: Scope | undefined = scopes.get(node); scope; scope = scope.parent) if (scope.names.has(name)) return scope; };
  const loaders = new Map<Scope, Set<string>>(), factories = new Set(["createRequire"]);
  const loaderAlias = (at: Node, name: string) => { const scope = binding(at, name); return scope !== undefined && loaders.get(scope)?.has(name) === true; };
  const loaderCopies: [Node, string, string][] = [];
  // createRequire may be imported or destructured under another name.
  (function imports(node: Node) {
    if (is(node, "ImportDeclaration") && moduleBuiltin(node.source)) for (const item of node.specifiers) if (is(item, "ImportSpecifier") && propertyName(item.imported) === "createRequire") factories.add(item.local.name);
    if (is(node, "VariableDeclarator") && is(node.id, "ObjectPattern")) for (const item of node.id.properties) if (is(item, "ObjectProperty") && !item.computed && propertyName(item.key) === "createRequire" && is(item.value, "Identifier")) factories.add(item.value.name);
    forEachChild(node, imports);
  })(source);
  (function collect(node: Node) {
    // A declaration's initializer and a later plain assignment both give the binding a value.
    const target = is(node, "VariableDeclarator") ? node.id : is(node, "AssignmentExpression") && node.operator === "=" ? unwrap(node.left) : undefined;
    if (is(target, "Identifier")) {
      const init = unwrap(is(node, "VariableDeclarator") ? node.init : (node as { right: Node }).right), access = init ? member(init) : undefined, callee = is(init, "CallExpression") ? unwrap(init.callee) : undefined, scope = binding(node, target.name);
      if (scope && is(init, "Identifier") && !/^_*require$/.test(init.name)) loaderCopies.push([node, target.name, init.name]);
      if (scope && ((is(init, "Identifier") && /^_*require$/.test(init.name)) || access?.name === "require" || (callee && (is(callee, "Identifier") ? factories.has(callee.name) : member(callee)?.name === "createRequire")))) (loaders.get(scope) ?? loaders.set(scope, new Set()).get(scope)!).add(target.name);
    }
    forEachChild(node, collect);
  })(source);
  // A copy of a loader is a loader, whichever declaration comes first in the source.
  for (let changed = true; changed;) {
    changed = false;
    for (const [node, alias, source] of loaderCopies) if (loaderAlias(node, source) && !loaderAlias(node, alias)) { const scope = binding(node, alias)!; (loaders.get(scope) ?? loaders.set(scope, new Set()).get(scope)!).add(alias); changed = true; }
  }
  const loadsFrom = (callee: Node | null | undefined, at: Node) => is(callee, "Import") || (is(callee, "Identifier") ? /^_*require$/.test(callee.name) || loaderAlias(at, callee.name) : (callee ? member(callee)?.name === "require" : false));
  /** The reference lies within the first argument of a loading call. */
  const insideLoad = (node: Node, ancestors: Node[]) => {
    let child = node;
    for (let index = ancestors.length - 1; index >= 0; child = ancestors[index--]!) {
      const ancestor = ancestors[index]!;
      if (is(ancestor, "ImportExpression") && ancestor.source === child) return true;
      if ((is(ancestor, "CallExpression") || is(ancestor, "OptionalCallExpression")) && ancestor.arguments[0] === child && loadsFrom(unwrap(ancestor.callee), ancestor)) return true;
    }
    return false;
  };
  const found: LocationReference[] = [];
  function visit(node: Node, ancestors: Node[]) {
    const scope = scopes.get(node), parent = ancestors.at(-1);
    if (!scope) return;
    let expression: string | undefined;
    const access = member(node);
    const base = access ? unwrap(access.base) : undefined;
    if (access && base && isImportMeta(base) && access.name && expressions.has(access.name)) expression = `import.meta.${access.name}`;
    // A private class member such as #__dirname is a name, not a reference.
    if ((is(node, "Identifier") || isReferencedJSXName(node)) && globals.has(node.name) && !bindings.has(node) && !is(parent, "PrivateName")) {
      let shadowed = false;
      for (let s: Scope | undefined = scope; s; s = s.parent) if (s.names.has(node.name)) { shadowed = true; break; }
      if (!isNonReferenceIdentifier(node) && !shadowed) expression = node.name;
    }
    if (expression) {
      const point = node.loc!.start;
      found.push({ start: node.start!, end: node.end!, line: point.line, column: point.column + 1, expression, shorthand: is(parent, "ObjectProperty") && parent.shorthand && parent.value === node, written: written(node, ancestors), loaded: insideLoad(node, ancestors) });
    }
    ancestors.push(node);
    for (const child of children(node)) visit(child, ancestors);
    ancestors.pop();
  }
  visit(source, []);
  return found;
}

/** The first reference to each location expression. Advisory syntax analysis only; neither imports nor application code are executed. */
export function moduleLocations(code: string, file: string, analysis?: () => SourceFile): LocationWarning[] {
  const found = new Map<string, LocationWarning>();
  for (const { line, column, expression } of locationReferences(code, file, analysis)) if (!found.has(expression)) found.set(expression, { code: "BUNKO_MODULE_LOCATION", file, line, column, expression });
  return [...found.values()];
}

/**
 * Paths a module appears to read next to itself: the string arguments that follow a directory reference in a call, as in
 * `path.join(__dirname, "..", "protos")`, or a string appended to one. Relative to the module's directory and normalized;
 * advisory only, since neither scopes nor the called function are examined.
 */
export function locationJoins(code: string, file: string, analysis?: () => SourceFile): string[] {
  if (!/__dirname|import/.test(code)) return [];
  const source = analysis?.() ?? parseSource(code, file), found = new Set<string>();
  const directory = (node: Node | null | undefined) => { if (!node) return false; const access = member(node); return is(node, "Identifier") ? node.name === "__dirname" : access !== undefined && isImportMeta(access.base) && (access.name === "dir" || access.name === "dirname"); };
  const add = (parts: string[]) => { const path = parts.join("/").split("/").reduce<string[]>((out, part) => { if (part === "..") { if (out.length && out.at(-1) !== "..") out.pop(); else out.push(".."); } else if (part && part !== ".") out.push(part); return out; }, []).join("/"); if (path && path.length <= 1024 && !/[\x00-\x1f\\]/.test(path)) found.add(path); };
  (function visit(node: Node) {
    if (is(node, "CallExpression") || is(node, "OptionalCallExpression")) {
      const start = node.arguments.findIndex((argument) => directory(argument));
      if (start >= 0) { const parts: string[] = []; for (const argument of node.arguments.slice(start + 1)) { const value = stringValue(argument); if (value === undefined) break; parts.push(value); } if (parts.length) add(parts); }
    }
    if (is(node, "BinaryExpression") && node.operator === "+" && directory(node.left)) { const value = stringValue(node.right); if (value !== undefined) add([value]); }
    forEachChild(node, visit);
  })(source);
  return [...found].sort();
}

const moduleBuiltin = (node: Node | null | undefined) => ["module", "node:module"].includes(stringValue(node) ?? "");

/** A literal resolve call with its source range, which `build.packageFiles` replaces with the relocated path. */
/** `local` marks a resolver that starts from the calling module (its own `require` or `import.meta.require`), unlike one made by `createRequire`; `argumentCount` exposes an options argument that changes the lookup. */
/** `loaded` marks a call whose result is passed straight to `require` or `import()`. */
export interface ResolveReference { start: number; end: number; line: number; column: number; specifier: string; local: boolean; argumentCount: number; loaded: boolean }

/** Literal `require.resolve("<package>")` calls for bare specifiers, through the module's own `require`, one made by node:module's `createRequire`, or Bun's `import.meta.require` (which the bundler's `__require` helper aliases); `kept` names specifiers that still resolve at run time (builtins and runtime externals). Advisory syntax analysis only. */
export function resolveReferences(code: string, file: string, kept: (specifier: string) => boolean, analysis?: () => SourceFile): ResolveReference[] {
  // Escaped identifiers also need parsing, even when their spelling hides the call.
  if (!/resolve|\\/.test(code)) return [];
  const source = analysis?.() ?? parseSource(code, file);
  // Class heritage expressions are visited below, so they need their scopes too.
  const { scopes } = lexicalScopes(source);
  const binding = (node: Node, name: string) => { for (let s: Scope | undefined = scopes.get(node); s; s = s.parent) if (s.names.has(name)) return s; };
  // Every role is a lexical binding, not a name: node:module itself, its createRequire, and the resolvers
  // createRequire initialized. A local binding named `require` is the runtime resolver only as one of those.
  type Bindings = Map<Scope, Set<string>>;
  const factories: Bindings = new Map(), modules: Bindings = new Map(), created: Bindings = new Map(), metaAliases: Bindings = new Map(), reassigned: Bindings = new Map();
  const declarations = new Map<Scope, Map<string, number>>(), requireAliases: Bindings = new Map();
  /** The module's own CommonJS require was replaced somewhere, so it may no longer resolve from this module. */
  let requireWritten = false, resolveOverridden = false;
  /** Writes under a computed key that cannot be named, with the object written to. */
  const unknownWrites: [Node, Node | null | undefined][] = [];
  /** `const alias = source` declarations, resolved after collection so a closure may copy a later declaration. */
  const copies: [Node, string, string][] = [];
  const write = (node: Node, name: string) => { mark(reassigned, node, name); if (name === "require" && !binding(node, name)) requireWritten = true; };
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
  /** Identifiers that an assignment or loop target writes, through any destructuring pattern. */
  const targets = (node: Node | null | undefined): string[] => { const target = unwrap(node); return is(target, "Identifier") ? [target.name]
    : is(target, "ArrayPattern") ? target.elements.flatMap((element) => targets(element))
    : is(target, "ObjectPattern") ? target.properties.flatMap((property) => targets(is(property, "ObjectProperty") ? property.value : property.argument))
    : is(target, "AssignmentPattern") ? targets(target.left) : is(target, "RestElement") ? targets(target.argument) : []; };
  /** Member expressions that an assignment or loop target writes, through any destructuring pattern. */
  const memberTargets = (node: Node | null | undefined): Node[] => { const target = unwrap(node); return !target ? []
    : is(target, "ArrayPattern") ? target.elements.flatMap((element) => memberTargets(element))
    : is(target, "ObjectPattern") ? target.properties.flatMap((property) => memberTargets(is(property, "ObjectProperty") ? property.value : property.argument))
    : is(target, "AssignmentPattern") ? memberTargets(target.left) : is(target, "RestElement") ? memberTargets(target.argument) : member(target) ? [target] : []; };
  /** `import.meta.require`: Bun's module-relative resolver, and what its bundler assigns to `__require` for the bun target. */
  const metaRequire = (node: Node | null | undefined) => { const inner = unwrap(node), access = inner ? member(inner) : undefined, base = unwrap(access?.base); return access?.name === "require" && is(base, "MetaProperty") && base.meta.name === "import" && base.property.name === "meta"; };
  (function collect(node: Node) {
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier") && metaRequire(node.init)) { mark(created, node, node.id.name); mark(metaAliases, node, node.id.name); }
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier")) { const init = unwrap(node.init); if (is(init, "Identifier") && binding(node, init.name)) copies.push([node, node.id.name, init.name]); }
    // `const load = require` loads modules like require itself.
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier")) { const init = unwrap(node.init); if (is(init, "Identifier") && init.name === "require" && !binding(node, "require")) mark(requireAliases, node, node.id.name); }
    // An alias that is assigned again may hold any resolver, so it no longer counts as starting at this module.
    if (is(node, "AssignmentExpression")) for (const name of targets(node.left)) write(node, name);
    // Resolvers share their resolve method with their aliases, so overriding it anywhere leaves every call to run.
    const written = is(node, "AssignmentExpression") ? node.left : (is(node, "ForOfStatement") || is(node, "ForInStatement")) ? node.left
      : is(node, "UpdateExpression") ? node.argument : is(node, "UnaryExpression") && node.operator === "delete" ? node.argument : undefined;
    // Replacing import.meta.require (or any object's require) is treated the same way.
    for (const target of written ? memberTargets(written) : []) {
      const access = member(target)!;
      if (access.name === "resolve" || access.name === "require") resolveOverridden = true;
      // A computed key whose value is unknown may name either property; whether its object is a resolver is known once aliases are resolved.
      else if (access.name === undefined) unknownWrites.push([target, unwrap(access.base)]);
    }
    if (is(node, "UpdateExpression") && is(unwrap(node.argument), "Identifier")) write(node, (unwrap(node.argument) as { name: string }).name);
    if ((is(node, "ForOfStatement") || is(node, "ForInStatement")) && !is(node.left, "VariableDeclaration")) for (const name of targets(node.left)) write(node, name);
    // A parameter is a declaration too: a var of the same name shares its binding and its value from the caller.
    if (is(node, "FunctionDeclaration") || is(node, "FunctionExpression") || is(node, "ArrowFunctionExpression") || is(node, "ObjectMethod") || is(node, "ClassMethod") || is(node, "ClassPrivateMethod")) {
      for (const name of node.params.flatMap((param) => targets(is(param, "TSParameterProperty") ? param.parameter : param))) {
        const scope = binding(node.body, name);
        if (scope) { const counts = declarations.get(scope) ?? declarations.set(scope, new Map()).get(scope)!; counts.set(name, (counts.get(name) ?? 0) + 1); }
      }
    }
    // A function-scoped binding can be declared more than once, and every further declaration may write it.
    if (is(node, "VariableDeclarator")) for (const name of targets(node.id)) {
      const scope = binding(node, name);
      if (!scope) continue;
      const counts = declarations.get(scope) ?? declarations.set(scope, new Map()).get(scope)!, count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);
      if (count > 1) mark(reassigned, node, name);
    }
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier") && is(node.init, "CallExpression")) {
      const callee = node.init.callee, access = member(callee);
      if (is(callee, "Identifier") ? marked(factories, node.init, callee.name) : access?.name === "createRequire" && (is(access.base, "Identifier") ? marked(modules, node.init, access.base.name) : requiresModule(access.base))) mark(created, node, node.id.name);
    }
    forEachChild(node, collect);
  })(source);
  // An alias carries every role of the binding it copies, including the doubt that a write left on it.
  for (let changed = true; changed;) {
    changed = false;
    for (const [node, alias, source] of copies) for (const roles of [created, metaAliases, requireAliases, reassigned]) if (marked(roles, node, source) && !marked(roles, node, alias)) { mark(roles, node, alias); changed = true; }
  }
  // Only a resolver or import.meta (whose require is one) can lose its resolve method through such a write.
  for (const [at, base] of unknownWrites) {
    if (is(base, "MetaProperty") || metaRequire(base)) resolveOverridden = true;
    else if (is(base, "Identifier") && (binding(at, base.name) ? [created, metaAliases, requireAliases].some((roles) => marked(roles, at, base.name)) : base.name === "require")) resolveOverridden = true;
  }
  const found: ResolveReference[] = [];
  /** The call's result is what a `require(...)`, `import.meta.require(...)` or `import(...)` loads. */
  /** A callee that loads code: `import()`, a require function, `<object>.require`, a resolver, or an alias of any of them. */
  const loader = (callee: Node | null | undefined, at: Node) => is(callee, "Import") || (is(callee, "Identifier") ? /^_*require$/.test(callee.name) || marked(created, at, callee.name) || marked(requireAliases, at, callee.name) : (callee ? member(callee)?.name === "require" : false));
  /** The call lies anywhere within what a loader loads, such as one branch of a conditional. */
  const loads = (node: Node, ancestors: Node[]) => {
    let child = node;
    for (let index = ancestors.length - 1; index >= 0; child = ancestors[index--]!) {
      const ancestor = ancestors[index]!;
      if (is(ancestor, "ImportExpression") && ancestor.source === child) return true;
      if ((is(ancestor, "CallExpression") || is(ancestor, "OptionalCallExpression")) && ancestor.arguments[0] === child && loader(unwrap(ancestor.callee), ancestor)) return true;
    }
    return false;
  };
  function visit(node: Node, ancestors: Node[]) {
    if (is(node, "CallExpression") || is(node, "OptionalCallExpression")) {
      // Parentheses around the callee or its object do not change the resolver.
      const callee = unwrap(node.callee), access = callee ? member(callee) : undefined, base = unwrap(access?.base), specifier = stringValue(node.arguments[0]);
      if (access?.name === "resolve" && (is(base, "Identifier") || metaRequire(base)) && specifier !== undefined && specifier.length <= 512 && /^(?:@[a-zA-Z0-9_.-]+\/)?[a-zA-Z0-9_.-]+(?:\/[^\x00-\x1f\\]*)?$/.test(specifier) && !specifier.startsWith(".") && !kept(specifier)) {
        if (!is(base, "Identifier") || (binding(node, base.name) ? marked(created, node, base.name) || marked(requireAliases, node, base.name) : base.name === "require")) {
          const point = node.loc!.start;
          const local = resolveOverridden ? false : !is(base, "Identifier") ? true : !binding(node, base.name) ? !requireWritten : !marked(reassigned, node, base.name) && (marked(metaAliases, node, base.name) || (marked(requireAliases, node, base.name) && !requireWritten));
          found.push({ start: node.start!, end: node.end!, line: point.line, column: point.column + 1, specifier, local, argumentCount: node.arguments.length, loaded: loads(node, ancestors) });
        }
      }
    }
    ancestors.push(node);
    for (const child of children(node)) visit(child, ancestors);
    ancestors.pop();
  }
  visit(source, []);
  return found;
}

/** The first flagged call for each specifier. Advisory syntax analysis only. */
export function packageResolves(code: string, file: string, kept: (specifier: string) => boolean, analysis?: () => SourceFile): ResolveWarning[] {
  const found = new Map<string, ResolveWarning>();
  for (const { line, column, specifier } of resolveReferences(code, file, kept, analysis)) if (!found.has(specifier)) found.set(specifier, { code: "BUNKO_PACKAGE_RESOLVE", file, line, column, specifier });
  return [...found.values()];
}

/** Package owning a context-relative file and its directory, or undefined for application code. Isolated layouts nest packages as node_modules/.bun/<id>/node_modules/<name>, so the final node_modules segment is authoritative. */
export function locationPackageDirectory(file: string): { name: string; directory: string } | undefined {
  const parts = file.split("/"), index = parts.lastIndexOf("node_modules");
  if (index < 0) return undefined;
  const width = parts[index + 1]?.startsWith("@") ? 2 : 1, name = parts.slice(index + 1, index + 1 + width).join("/");
  return parts.length > index + 1 + width && packageName.test(name) && !name.startsWith(".") ? { name, directory: parts.slice(0, index + 1 + width).join("/") } : undefined;
}

/** Package owning a context-relative file, or undefined for application code. */
export function locationPackage(file: string): string | undefined { return locationPackageDirectory(file)?.name; }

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
/** `resolved` names packages that bundled code locates through `require.resolve`; compile-mode advice lists them for build.packageFiles as well. */
export function locationHint(packages: LocationPackage[] | undefined, compile = false, resolved: string[] = []): string | undefined {
  const listing = (owners: string[]) => `List ${owners.map((name) => JSON.stringify(name)).join(", ")} in build.packageFiles with the paths inside ${owners.length === 1 ? "the package that it reads" : "each package that they read"}, so bunko ships those files and points the code at them, or build this application in bundle or source mode`;
  if (!packages?.length) {
    if (!compile || !resolved.length) return undefined;
    const owners = [...new Set(resolved)].sort(), one = owners.length === 1;
    return `${owners.map((name) => JSON.stringify(name)).join(", ")} ${one ? "is" : "are"} located through require.resolve, and a compiled executable has no node_modules to keep ${one ? "it" : "them"} in (compile mode rejects bunko.external). ${listing(owners)}`;
  }
  const externals = new Set<string>(), reached = new Map<string, string[]>(), unknown: string[] = [];
  for (const item of packages) {
    if (item.declared) externals.add(item.name);
    else if (item.via.length) { const key = item.via.join(", "); for (const name of item.via) externals.add(name); (reached.get(key) ?? reached.set(key, []).get(key)!).push(item.name); }
    else unknown.push(item.name);
  }
  const quoted = (names: Iterable<string>) => [...names].sort().map((name) => JSON.stringify(name)).join(", ");
  const parts: string[] = [];
  const through = reached.size ? ` (${[...reached].map(([via, names]) => `${names.join(", ")} reached through ${via}`).join("; ")})` : "";
  if (compile) {
    // build.packageFiles relocates the packages that read their own files, not the declared dependencies that load them.
    const owners = [...new Set([...packages.map((item) => item.name), ...resolved])].sort(), many = externals.size + unknown.length !== 1;
    return `${quoted(new Set([...externals, ...unknown]))} ${many ? "read" : "reads"} files relative to ${many ? "their" : "its"} own location${through}, and a compiled executable has no node_modules to keep ${many ? "them" : "it"} in (compile mode rejects bunko.external). ${listing(owners)}`;
  }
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
