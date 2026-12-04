# Run Bun-built applications on Node

Set `runtime.kind: "node"` to use Bun's build toolchain and run the resulting image with Node. Bun remains the default. Dependency installation still uses Bun's isolated linker and `bun.lock`; npm/pnpm lockfiles are not consumed. Dependency-free projects need no lockfile. A source-mode target can instead package an npm/pnpm `node_modules` tree as supplied with [`depsSource: "vendored"`](SOURCE_MODE.md#vendored-dependencies); the Node runtime guard then also scans the reachable vendored dependency code.

```json
{
  "bunko": {
    "runtime": { "kind": "node", "node": "24", "args": ["--max-old-space-size=256"] }
  }
}
```

`--runtime-kind node` overrides the configured kind. Workspace `bunko.defaults.runtime` is inherited normally. `runtime.node` selects supported major `22` or `24`; otherwise a recognized major in an official Node or distroless base selects that major. Conflicting explicit majors or engine ranges fail before registry access. Without an explicit base, a compatible `engines.node` range selects 24, then 22, with 24 the default when no engine is declared. Custom bases, unversioned tags such as `node:latest`, digest-only Node references and local layouts require an explicit major or supported engine range. Ranges that cannot select a major's `.0.0` baseline need an explicit major and independent base-version verification. This selection does not assert that an arbitrary base satisfies an engine range.

| Output | Node support |
| --- | --- |
| Bundle | Bun targets Node, emits ESM `.mjs`, and bundles npm dependencies unless externalized. TypeScript build inputs are supported. |
| Source | JavaScript `.js`/`.mjs`/`.cjs` only. Module semantics come from the packaged package.json. No Bun `--no-install` flag is added. |
| Compile / SEA | Unsupported; select Bun compile or build a separate artifact. |
| Runtime injection | Unsupported; the base must already contain Node. |

Source mode does not rely on Node type stripping. Prebuild TS/JSX and point bunko at the generated directory; permitted application TS/JSX source files must be excluded. Declaration files do not count as executable source. Statically visible TS imports are rejected. See [the prebuilt example](../examples/prebuilt/README.md) for npm/pnpm build output and [the Node HTTP example](../examples/node-http/README.md) for a complete application.

## Bases and runtime identity

| libc | Default Node 24 base | Executable |
| --- | --- | --- |
| glibc | `gcr.io/distroless/nodejs24-debian13` | `/nodejs/bin/node` |
| musl | `node:24-alpine` | `/usr/local/bin/node` |

Node 22 uses equivalent `nodejs22-debian13` / `node:22-alpine` references. Pin digests for reproducible production builds. Official Node and recognized distroless bases infer their executable path; all custom bases and local layouts require `runtime.nodePath`. Builds verify that the selected file exists and is executable. They do not execute image code on the host or infer a trusted Node version from ELF strings.

```sh
bunko check-base --runtime-kind node --base gcr.io/distroless/nodejs24-debian13 \
  --platform linux/amd64,linux/arm64 --run
```

`--run` uses Docker with a nonroot, read-only container to execute `node --version`. For a custom base add `--runtime-path /absolute/path/to/node`. This validates startup and reports the actual version; it does not validate your application or certify native addon ABI compatibility. Build reports/SBOM/provenance retain the **declared, unverified** Node major. Bun's version/revision fields continue to identify the build toolchain. Node images receive `org.bunko.runtime.kind=node` and `org.bunko.node.version`; the runtime SBOM component is `pkg:generic/node@MAJOR`, not Bun.

## Compatibility boundaries

The static guard rejects global `Bun` API access, `bun` / `bun:*` imports and Bun-only `import.meta` APIs in included source and loaded bundle inputs. Comments, strings, type-only references and lexical local bindings are ignored. `check-config --deep` checks sanitized target entrypoints in bundle mode and permitted target sources in source mode; bundling checks all loaded sources, including dependencies. Unused Bun test/dev files do not block bundle mode. For both modes, the final app/dependency/asset layers are staged into a contained, temporary filesystem and Bun's Node-target resolver follows the selected entrypoints. Only reachable JavaScript is parsed for API compatibility; unrelated adapters and conditional exports for other runtimes are not rejected merely because they are packaged. This also applies to cache hits and imported dependency layers. Input files remain bounded to 64 MiB; package code and macros are never executed. Simple `typeof Bun` comparisons, conditional expressions, if/else and short-circuit guards are evaluated for Node (including Bun's minified `typeof Bun < "u"` form). Recognized guard tests are:

- `typeof Bun` compared with `"undefined"` (`===`, `!==`, `==`, `!=`) or with `"u"` (`<`, `>`, and their `=` forms);
- `X.Bun`, `X["Bun"]` or ``X[`Bun`]``, where `X` is an unbound `globalThis` or `global`, evaluated as `undefined` because Node's global object has no `Bun` property (a polyfill or getter that defines one is outside this contract). This covers `X.Bun` on its own, `!X.Bun`, `typeof X.Bun` compared as above, and `X.Bun` compared with `undefined`, `void 0` or `null`;
- optional chains rooted at that read, such as `globalThis.Bun?.version` or `globalThis.Bun?.file(path)`, also evaluated as `undefined`. Parentheses end the chain. The chain's result is followed only through the immediately enclosing expressions that may pass it on: parentheses, TypeScript `as`/`satisfies`/`!`/type assertions, sequence tails, assignment right sides, conditional branches and logical operands. If that result is then called, dereferenced, constructed or used as a template tag, it is rejected, so `(globalThis.Bun?.file)(path)`, `(0, globalThis.Bun?.file)(path)` and `(f = globalThis.Bun?.file)(path)` fail, while `(globalThis.Bun?.file)?.(path)` does not. When the result passes through anything else, such as a variable, `await`, an array or object literal, or a function call or return, later uses are not tracked: `const f = globalThis.Bun?.file; f(path)`, `(await globalThis.Bun?.file)(path)`, `[globalThis.Bun?.file][0](path)` and `({ f: globalThis.Bun?.file }).f(path)` are accepted and fail under Node. Computed keys, call arguments and later links that a short-circuited chain never evaluates are not checked, so `globalThis.Bun?.file(Bun.version)` is accepted;
- a heuristic for minified global aliases: a truthy `<name>.Bun` test, where `<name>` is an identifier or a member chain rooted at one, using dot or string-literal keys and optional parentheses (`n.g`, `n["g"]`, `(n.g)`), as in core-js's `i.Bun && "string" == typeof Bun.version` or webpack's `n.g.Bun`. It applies to the left side of `&&` and to the test of a conditional expression or `if`, including a test that starts with an `&&` chain such as `i.Bun && ready && Bun.file(path)`. Inside the branch it guards, only bare global `Bun` references are permitted. `bun:` imports, `import.meta` APIs and `Bun` members of global objects are still rejected there. The alias is produced at runtime and cannot be resolved statically, so this form trusts the code's runtime-detection intent. Its residual risk is an object with a truthy `Bun` property that is not a global object (for example `f({ Bun: true })`): that object reaches the branch and throws under Node. The final image must still be tested.

These tests apply in `&&`, `||`, `?:` and `if`/`else` positions. `&&`, `||` and `??` combinations are evaluated with JavaScript semantics: when the known left operand decides the result, the rest is ignored, so `globalThis.Bun && ready && Bun.file(path)` and `!globalThis.Bun || !ready || Bun.file(path)` are accepted; a combination whose result depends on an unknown operand stays conservative. `??` skips its right side only when the left side is known not to be `null` or `undefined`, so `globalThis.Bun ?? Bun.file(path)` is rejected. `typeof` also recognizes `Bun` inside parentheses or TypeScript wrappers, as in `typeof (Bun)`. Inside a guard test, a plain `=` assignment takes the value of its right side, and a nested conditional expression is evaluated when its own test is known, as in `if (x = globalThis.Bun?.version) …`. A `Bun` read on `globalThis` or `global` is accepted when it is the test of a conditional expression or `if`, the operand of `!` or `typeof`, either side of `==`, `!=`, `===` or `!==`, the left side of `&&`, `||` or `??`, or the base of an optional chain. Parentheses, TypeScript wrappers and the tail of a sequence expression are looked through, so `(0, globalThis.Bun) && Bun.file(path)` is a guard; earlier sequence operands are still checked. A read that passes the value on is still rejected:

- `globalThis.Bun.file(path)` and `const B = globalThis.Bun`;
- destructuring such as `const { Bun } = globalThis`;
- reads through a variable aliasing the global object, whether declared (`const g = globalThis`), assigned (`g = global`, `g ??= global`), given as a parameter or destructuring default (`function f(g = globalThis)`, `const { g = globalThis } = options`) or copied from another alias (`const h = g`). Aliases are resolved through lexical scope. The global object is also followed through parentheses, TypeScript wrappers, sequence tails (`(0, globalThis)`), assignments, either branch of a conditional, and either operand of `&&`, `||` or `??` (`a || globalThis`). The same applies to the object of a member access, so `(0, globalThis).Bun.file(path)` is rejected. Other flows are not tracked: a global object passed through `await`, an array or object literal, array destructuring, a function call or a return value does not create an alias (for example `const g = await globalThis` or `const [g] = [globalThis]`).

`self` and `window` are not Node globals: reading them throws ReferenceError under Node, so they are neither evaluated as guards nor accepted as alias bases, and `self.Bun` / `window.Bun` members are not checked as Bun API use. Negated alias tests and alias tests under `||` do not guard anything. A locally bound `globalThis` or `global` is neither evaluated as the global object nor accepted as an alias. Nested forms such as `typeof window !== "undefined" && window.Bun && Bun.version` are not recognized. Unknown conditions remain conservative. General control-flow reasoning, runtime-selected imports and custom loader behavior are not certified. Dynamic property construction, native behavior and every future API difference cannot be proven statically. Test your final image.

Runtime arguments use a Node allowlist, including heap limits, warning behavior, CA choices and profiling output options. Bun flags, entrypoint replacement, preload/import hooks and symlink-preservation overrides are unsupported. Application argv belongs in `args`. `NODE_ENV=production` remains the image default; bunko does not inject `BUN_RUNTIME_TRANSPILER_CACHE_PATH` for Node. Explicit or inherited environment settings retain their normal precedence.

Bun's installed dependency symlinks are resolved by Node's normal realpath behavior. ELF architecture/libc checks remain in force. N-API compatibility depends on the addon and runtime; Node-module-ABI addons may require different prebuilt binaries. No install scripts or host native compilation are enabled implicitly. Native dependencies still require an explicitly selected suitable base.

Rebase keeps the same strict ownership, loader, shared-library, native-code and ABI-policy checks. For Node, executable bytes must be identical before and after the operation; changing Node requires rebuilding. Bun-specific embedded revision checking is skipped only for validated Node metadata. Runtime kind is optional in existing metadata (absence means Bun), and unsupported kind/origin combinations are rejected. Rebased SBOMs preserve the declared Node component without claiming a new scan or version check.

Node and Bun application/dependency cache identities are separated. Existing Bun environment and metadata policies remain unchanged. As with other code changes, the builder fingerprint changes across versions; this is not a promise of identical image digests across CLI releases.

## Validation

`bun run build && bun run test:node` exercises glibc/musl × bundle/source × amd64/arm64. It loads disposable images into Docker and checks a real HTTP request, explicit asset read and UID 65532 under read-only/no-network constraints. Set `BUNKO_SMOKE_PLATFORMS` to select available emulation and `BUNKO_NODE_MAJOR=22` to test Node 22; CI exercises both supported majors. Unit tests additionally check configuration, API rejection, host Node execution, SBOM/provenance and identical-runtime rebasing. These tests do not cover every npm package or native addon. `bun run test:vendored-native` runs sharp from a vendored pnpm tree on a `node:24-bookworm-slim` base; see [vendored dependencies](SOURCE_MODE.md#vendored-dependencies).

References: [distroless Node images](https://github.com/GoogleContainerTools/distroless/blob/main/nodejs/README.md), [Node releases](https://github.com/nodejs/node/releases).


Portable-package acceptance on September 17, 2026 used Hono 4.13.8 (`hono/streaming`) and drizzle-orm 0.45.2 together. Both bundle and source images built successfully and their packaged payloads executed with host Node, returning the Hono streamed response and constructing a Drizzle SQL expression. This is package compatibility evidence, not a database-driver or all-adapter certification. Regression fixtures also cover unused Bun adapters, guarded runtime detection, unconditional reachable Bun APIs and cached layers. Shared lexical-scope changes do not expand Bun module-location diagnostics into class heritage; the Node API guard still inspects executable heritage expressions.
