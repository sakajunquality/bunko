import { forEachChild, is, isImportMeta, isNonReferenceIdentifier, isReferencedJSXName, member, moduleSpecifier, parent, propertyName, stringValue, type Node } from "./parser.ts";
import { lexicalScopes } from "./lexical-scopes.ts";
import { sourceAnalysis } from "./source-analysis.ts";
import { readdir, readFile } from "node:fs/promises";
import { join, relative } from "node:path";

/** Node's global object names. `self` and `window` are unbound under Node, so reading them throws instead of testing presence. */
const globalObjects = new Set(["globalThis", "global"]);
const notAliases = new Set([...globalObjects, "self", "window", "Bun"]);
const transparent = new Set(["ParenthesizedExpression", "TSAsExpression", "TSSatisfiesExpression", "TSNonNullExpression", "TSTypeAssertion", "TSInstantiationExpression"]);
const strip = (node: Node): Node => transparent.has(node.type) ? strip((node as Node & { expression: Node }).expression) : node;
/** The value an expression evaluates to through wrappers and sequence tails: `(0, require)` is still `require`. */
const tail = (node: Node): Node => { const n = strip(node); return is(n, "SequenceExpression") ? tail(n.expressions.at(-1)!) : n; };
/** Expressions whose result may be `child`'s value: wrappers, sequence tails, assignment right sides, conditional branches and logical operands. */
function forwards(p: Node | undefined, child: Node): boolean {
  if (!p) return false;
  if (transparent.has(p.type)) return true;
  if (is(p, "SequenceExpression")) return p.expressions.at(-1) === child;
  if (is(p, "AssignmentExpression")) return ["=", "||=", "&&=", "??="].includes(p.operator) && p.right === child;
  if (is(p, "ConditionalExpression")) return p.test !== child;
  return is(p, "LogicalExpression");
}
/** Conservative: every expression whose result may be the operand's value. */
function results(node: Node): Node[] {
  const n = strip(node);
  if (is(n, "SequenceExpression")) return results(n.expressions.at(-1)!);
  if (is(n, "AssignmentExpression") && n.operator === "=") return results(n.right);
  if (is(n, "AssignmentExpression") && ["||=", "&&=", "??="].includes(n.operator)) return [...results(n.left), ...results(n.right)];
  if (is(n, "ConditionalExpression")) return [...results(n.consequent), ...results(n.alternate)];
  if (is(n, "LogicalExpression")) return [...results(n.left), ...results(n.right)];
  return [n];
}
const implicit = {};

/** Conservative static guard, not proof of compatibility for dynamically constructed APIs. */
export function rejectBunRuntime(code: string, file: string, analysis = sourceAnalysis(code, file), sourceMode = false): void {
  if (!/Bun|\bbun\b|\bimport\b|\\/.test(code) && !(sourceMode && /\.[cm]?tsx?[\'"`]/.test(code))) return;
  const source = analysis(), { scopes, bindings } = lexicalScopes(source);
  const declaring = (node: Node, name: string) => { for (let s = scopes.get(node); s; s = s.parent) if (s.names.has(name)) return s; };
  const unbound = (node: Node & { name: string }) => !declaring(node, node.name) && !bindings.has(node);
  const globalObject = (node: Node) => (is(node, "Identifier") || isReferencedJSXName(node)) && globalObjects.has(node.name) && unbound(node);
  /**
   * `g = globalThis` (declared, assigned, logically assigned, a parameter or destructuring default, or through another alias)
   * makes `g.Bun.file()` the same Bun API use. Resolved through scope to a fixed point; aliases only widen rejection, never
   * guard evaluation.
   */
  const aliases = new Map<object, Set<string>>(), edges: [Node & { name: string }, Node][] = [];
  const aliasKey = (node: Node & { name: string }) => declaring(node, node.name) ?? implicit;
  const globalAlias = (node: Node) => (is(node, "Identifier") || isReferencedJSXName(node)) && !bindings.has(node) && aliases.get(aliasKey(node))?.has(node.name) === true;
  const aliasValue = (node: Node) => results(node).some((n) => globalObject(n) || globalAlias(n));
  (function collect(node: Node) {
    if (is(node, "VariableDeclarator") && is(node.id, "Identifier") && node.init) edges.push([node.id, node.init]);
    if (is(node, "AssignmentExpression") && ["=", "||=", "&&=", "??="].includes(node.operator) && is(node.left, "Identifier")) edges.push([node.left, node.right]);
    if (is(node, "AssignmentPattern") && is(node.left, "Identifier")) edges.push([node.left, node.right]);
    forEachChild(node, collect);
  })(source);
  for (let changed = true; changed;) {
    changed = false;
    for (const [target, init] of edges) {
      const key = aliasKey(target), names = aliases.get(key) ?? new Set<string>();
      if (!names.has(target.name) && aliasValue(init)) { aliases.set(key, names.add(target.name)); changed = true; }
    }
  }
  /** `const {Bun: B} = globalThis` reads the API into a binding, like `const B = globalThis.Bun`. */
  const destructuresBun = (pattern: Node, init: Node | null | undefined) => is(pattern, "ObjectPattern") && !!init && aliasValue(init)
    && pattern.properties.some((p) => is(p, "ObjectProperty") && (p.computed ? stringValue(p.key) : propertyName(p.key)) === "Bun");
  /** `X.Bun` (or `X["Bun"]`) on an unbound global object is undefined under Node. */
  const globalBun = (node: Node) => { const access = member(node); return access?.name === "Bun" && globalObject(strip(access.base)); };
  /**
   * Heuristic, not proof. Minified bundles alias the global object at runtime (core-js `i.Bun && "string" == typeof Bun.version`,
   * webpack `n.g.Bun`), which cannot be resolved statically. A truthy `<identifier or member chain>.Bun` test (dot or string keys) that
   * guards global `Bun` references is trusted as runtime detection: on Node the guarded reference would throw ReferenceError for
   * any object whose `Bun` property were truthy, so such code is written to take the branch only where the object is Bun's global.
   * Residual risk: an object with a truthy `Bun` property that is not a global object (`f({Bun: true})`) reaches the branch and
   * throws under Node; test the final image. Only bare global `Bun` references are exempted inside the branch; `bun:` imports,
   * `import.meta` APIs and global-object `Bun` members are still checked. Negated or `||` tests and bases named `globalThis`,
   * `global`, `self` or `window` (unbound ones are evaluated or throw under Node; bound ones are deliberately not the global)
   * are not aliases.
   */
  const aliasProbe = (test: Node): boolean => {
    const n = strip(test); if (is(n, "LogicalExpression") && n.operator === "&&") return aliasProbe(n.left);
    if (is(n, "SequenceExpression")) return aliasProbe(n.expressions.at(-1)!);
    const access = member(n); if (access?.name !== "Bun" || !is(n, "MemberExpression")) return false;
    let base = strip(access.base); while (is(base, "MemberExpression") && (!base.computed || stringValue(base.property) !== undefined)) base = strip(base.object);
    return is(base, "Identifier") && !notAliases.has(base.name);
  };
  /**
   * Parentheses end an optional chain: `(globalThis.Bun?.file)("x")` calls undefined under Node. The chain's result is followed
   * through every expression that may forward it (`(0, chain)`, `(f = chain)`, `c ? chain : x`, `chain || x`) to its consumer.
   */
  const dereferenced = (node: Node) => {
    let child = node, p = parent(node); while (p && forwards(p, child)) { child = p; p = parent(p); }
    if (is(p, "MemberExpression") || is(p, "OptionalMemberExpression")) return p.object === child && !(is(p, "OptionalMemberExpression") && p.optional);
    if (is(p, "CallExpression") || is(p, "OptionalCallExpression") || is(p, "NewExpression")) return p.callee === child && !(is(p, "OptionalCallExpression") && p.optional);
    return is(p, "TaggedTemplateExpression") && p.tag === child;
  };
  /** A global-object `Bun` read is permitted only where its Node value (undefined) is tested or short-circuited, never passed on. */
  const presenceTest = (node: Node) => {
    let child = node, p = parent(node);
    while (p && (transparent.has(p.type) || is(p, "SequenceExpression") && p.expressions.at(-1) === child)) { child = p; p = parent(p); }
    if (is(p, "UnaryExpression")) return ["typeof", "!"].includes(p.operator);
    if (is(p, "LogicalExpression")) return p.left === child;
    if (is(p, "ConditionalExpression") || is(p, "IfStatement")) return p.test === child;
    if (is(p, "BinaryExpression")) return ["==", "===", "!=", "!=="].includes(p.operator);
    if (!(is(p, "OptionalMemberExpression") && p.object === child || is(p, "OptionalCallExpression") && p.callee === child) || !p.optional) return false;
    let top: Node = p; for (let up = parent(top); (is(up, "OptionalMemberExpression") && up.object === top) || (is(up, "OptionalCallExpression") && up.callee === top); up = parent(top)) top = up!;
    return !dereferenced(top);
  };
  const unknown = Symbol("unknown");
  /** Node value of a guard test: real primitives (undefined, null, string, boolean), so `typeof`, `!` and comparisons keep JavaScript semantics. */
  function value(node: Node): string | boolean | null | undefined | typeof unknown {
    if (transparent.has(node.type)) return value(strip(node));
    /** Earlier operands are still visited for API use; only the tail is the result. */
    if (is(node, "SequenceExpression")) return value(node.expressions.at(-1)!);
    if (is(node, "AssignmentExpression") && node.operator === "=") return value(node.right);
    if (is(node, "ConditionalExpression")) { const test = value(node.test); return test === unknown ? unknown : value(test ? node.consequent : node.alternate); }
    const text = stringValue(node); if (text !== undefined) return text;
    if (is(node, "LogicalExpression")) {
      /** JavaScript semantics: the left operand alone decides unless evaluation reaches the right operand. */
      const left = value(node.left); if (left === unknown) return unknown;
      if (node.operator === "&&") return left ? value(node.right) : left;
      if (node.operator === "||") return left ? left : value(node.right);
      return left === null || left === undefined ? value(node.right) : left;
    }
    if (is(node, "BooleanLiteral")) return node.value;
    if (is(node, "NullLiteral")) return null;
    if (is(node, "Identifier") && node.name === "undefined" && unbound(node)) return undefined;
    if (globalBun(node)) return undefined;
    if (is(node, "OptionalMemberExpression") || is(node, "OptionalCallExpression")) {
      /** An optional link on an undefined value short-circuits the whole chain, including later non-optional links. */
      const inner = is(node, "OptionalMemberExpression") ? node.object : node.callee;
      return (node.optional || is(inner, "OptionalMemberExpression") || is(inner, "OptionalCallExpression")) && value(inner) === undefined ? undefined : unknown;
    }
    if (is(node, "UnaryExpression") && node.operator === "void") return undefined;
    if (is(node, "UnaryExpression") && node.operator === "typeof") {
      const argument = strip(node.argument); if (is(argument, "Identifier") && argument.name === "Bun" && unbound(argument)) return "undefined";
      const inner = value(node.argument); return inner === unknown ? unknown : typeof inner;
    }
    if (is(node, "UnaryExpression") && node.operator === "!") { const inner = value(node.argument); return inner === unknown ? unknown : !inner; }
    if (is(node, "BinaryExpression")) {
      const left = value(node.left), right = value(node.right);
      if (left === unknown || right === unknown) return unknown;
      if (typeof left === "string" && typeof right === "string") {
        if (node.operator === "<") return left < right;
        if (node.operator === "<=") return left <= right;
        if (node.operator === ">") return left > right;
        if (node.operator === ">=") return left >= right;
      }
      if (node.operator === "===") return left === right;
      if (node.operator === "!==") return left !== right;
      if (node.operator === "==") return left == right;
      if (node.operator === "!=") return left != right;
    }
    return unknown;
  }
  function visit(node: Node, bunAllowed = false) {
    if (!scopes.has(node)) return;
    if (is(node, "ConditionalExpression") || is(node, "IfStatement")) {
      visit(node.test, bunAllowed); const result = value(node.test);
      if (result === unknown || Boolean(result)) visit(node.consequent, bunAllowed || result === unknown && aliasProbe(node.test));
      if (node.alternate && (result === unknown || !result)) visit(node.alternate, bunAllowed);
      return;
    }
    if (is(node, "LogicalExpression")) {
      visit(node.left, bunAllowed); const left = value(node.left);
      if (left === unknown || (node.operator === "&&" ? Boolean(left) : node.operator === "||" ? !left : left === null || left === undefined)) visit(node.right, bunAllowed || node.operator === "&&" && left === unknown && aliasProbe(node.left));
      return;
    }
    let incompatible = false;
    if (!bunAllowed && (is(node, "Identifier") || isReferencedJSXName(node)) && node.name === "Bun" && unbound(node)) {
      let p = parent(node); while (p && transparent.has(p.type)) p = parent(p);
      incompatible = !isNonReferenceIdentifier(node) && !(is(p, "UnaryExpression") && p.operator === "typeof");
    }
    const access = member(node);
    if (access) {
      if (isImportMeta(tail(access.base)) && ["require", "dir", "path"].includes(access.name ?? "")) incompatible = true;
      if (access.name === "Bun" && aliasValue(access.base) && !presenceTest(node)) incompatible = true;
    }
    if (is(node, "VariableDeclarator") && destructuresBun(node.id, node.init)) incompatible = true;
    if ((is(node, "AssignmentExpression") && node.operator === "=" || is(node, "AssignmentPattern")) && destructuresBun(node.left, node.right)) incompatible = true;
    let specifier = moduleSpecifier(node);
    if (is(node, "CallExpression") || is(node, "OptionalCallExpression")) {
      /** Wrappers and sequence tails do not change the callee: `(0, require)("bun:sqlite")` still loads the module. */
      const callee = tail(node.callee);
      if (!specifier && is(callee, "Identifier") && callee.name === "require") specifier = node.arguments[0];
      if (is(callee, "Identifier") && !unbound(callee)) specifier = undefined;
    }
    const text = stringValue(specifier);
    if (text === "bun" || text?.startsWith("bun:")) incompatible = true;
    if (sourceMode && text !== undefined && /\.[cm]?tsx?$/.test(text)) throw new Error("Node source mode does not support TypeScript imports; prebuild to JavaScript");
    if (incompatible) throw new Error(`Bun-only runtime API in ${file}:${node.loc!.start.line}; use Node-compatible APIs for runtime.kind node`);
    /** A chain link that short-circuits under Node never evaluates its computed key, arguments or later links. */
    if (is(node, "OptionalMemberExpression") || is(node, "OptionalCallExpression")) {
      const inner = is(node, "OptionalMemberExpression") ? node.object : node.callee;
      if ((node.optional || is(inner, "OptionalMemberExpression") || is(inner, "OptionalCallExpression")) && value(inner) === undefined) return visit(inner, bunAllowed);
    }
    forEachChild(node, (child) => visit(child, bunAllowed));
  }
  visit(source);
}
/** Scan only an already sanitized snapshot; do not follow dependency symlinks. */
export async function checkNodeSources(root: string, sourceMode: boolean, dependencies = false): Promise<void> {
  async function walk(directory: string) {
    for (const entry of await readdir(directory, { withFileTypes: true })) {
      if ([".bunko-output", ".bunko-build"].includes(entry.name) || entry.name === "node_modules" && !dependencies) continue;
      const path = join(directory, entry.name), local = relative(root, path);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name)) {
        if (sourceMode && !local.split("/").includes("node_modules") && !/\.[cm]?js$/.test(entry.name)) throw new Error("Node source mode accepts JavaScript source only; prebuild TypeScript/JSX and exclude original sources");
        const code = await readFile(path, "utf8"); rejectBunRuntime(code, local, undefined, sourceMode);
      }
    }
  }
  await walk(root);
}

/** Entry-only preflight avoids rejecting unused test/development files in bundle mode. */
export async function checkNodeApplication(root: string, entries: string[], sourceMode: boolean): Promise<void> {
  if (sourceMode) return checkNodeSources(root, true);
  for (const entry of entries) rejectBunRuntime(await readFile(join(root, entry), "utf8"), entry);
}
