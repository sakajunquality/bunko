# Shared configuration and runtime options

The CLI process itself must run on a supported Bun version, including for diagnostics and `version`. `--bun-path` selects the build toolchain; it does not replace the Bun interpreter running the CLI.

## Runtime settings reference

| Key | Meaning | Guide |
| --- | --- | --- |
| `runtime.kind` | `bun` (default) or `node`; `--runtime-kind` overrides it | [Node runtime](NODE_RUNTIME.md) |
| `runtime.node` | Declared Node major (`22` or `24`), with supported engine/base selection rules | [Runtime identity](NODE_RUNTIME.md#bases-and-runtime-identity) |
| `runtime.nodePath` | Absolute Node executable path in custom bases or layouts | [Node bases](NODE_RUNTIME.md#bases-and-runtime-identity) |
| `runtime.bunPath` | Absolute Bun executable path (Bun mode only) | [Runtime injection](RUNTIME_INJECTION.md) |
| `runtime.libc` | `glibc` or `musl` target policy | [musl support](MUSL.md) |
| `runtime.cpu` | `baseline` or `modern` x64 runtime build for compile mode and runtime injection | [compile mode](COMPILE.md#x64-runtime-build) |
| `runtime.inject` | `release` for authenticated Bun runtime injection | [Runtime injection](RUNTIME_INJECTION.md) |
| `runtime.args` | Runtime-specific argv before the application entrypoint | [Runtime arguments](#bun-runtime-arguments) |

## Workspace defaults

A workspace root can declare `bunko.defaults` for shared application settings:

```json
{
  "workspaces": ["packages/*"],
  "bunko": {
    "defaults": {
      "mode": "source",
      "workdir": "/srv",
      "user": "65532:65532",
      "runtime": { "args": ["--smol"] },
      "env": { "NODE_ENV": "production" },
      "toolchain": { "version": "1.4.5" }
    }
  }
}
```

Defaults apply to selected members and to a selected runnable workspace root. Member settings override defaults, and invocation options retain their existing precedence. Arrays replace inherited arrays. Environment, label, annotation, build, runtime, dependency-policy and toolchain maps merge by key; `build.define` also merges per define key. Set a map to `null` to clear it, for example `"build": null` when a source-mode member must clear inherited bundler settings. An empty array clears inherited runtime/application arguments or asset selections.

Entrypoints, entrypoint names, image names, target enablement and sharedDeps are not defaultable: they determine discovery or target identity. `bunko.defaults` is accepted only at the workspace root. Paths in defaults are interpreted in each selected member's context under the ordinary setting rules; shared absolute image destinations still undergo collision checks.

`check-config` and `doctor` report `inheritedDefaults` for each target, and build logs list inherited leaf keys. Member resets and invocation overrides are reflected in that list. Values are not logged. Review the workspace root when keys such as `user`, `deps.allowIgnoredScripts`, `runtime.inject`, or `runtime.caCertificates` are inherited: defaults are explicit shared policy, including an explicitly configured root user.

## Image user

`bunko.user` (or `--image-user`) requires canonical numeric `uid[:gid]` values. Explicit `"0:0"` permits root. Without an explicit value, only canonical numeric nonzero base UIDs are inherited; empty, signed/zero-padded IDs and all names (including `nonroot`, which a base can map to UID 0) fall back to `65532:65532`. Numeric users also let Kubernetes evaluate `runAsNonRoot` without resolving names. IDs must be at most 4294967294.

## Undeclared runtime imports

```json
{
  "bunko": {
    "deps": { "strategy": "closure", "undeclaredImports": "warn" }
  }
}
```

`deps.undeclaredImports` controls the closure-strategy scan for packages that import a name they do not declare (see [APPLICATION_COMPATIBILITY.md](APPLICATION_COMPATIBILITY.md)). The scan covers only the files a package's entry points (`main`, `module`, `exports`, `bin`, a string `browser`) reach through relative imports, so tests and benchmarks that packages ship to npm do not produce findings; a package without any resolvable entry point is scanned whole, minus well-known test directories and file names. `warn` (default) logs one `BUNKO_UNDECLARED_IMPORT` line per package and missing name and continues; `error` fails the build when any are found; `strict` behaves like `error` and additionally logs and fails on optional imports; `off` skips the scan. Unknown values are rejected.

A missing name is *optional* when the package guards every use of it itself, across every file the scan reaches, not just the file that introduced it: every literal naming it is the argument of `require.resolve()`, or of `require()`/`import()` inside a `try` block that a `catch` handler protects, at any nesting depth. Every other position keeps the name a regular finding — a static `import`/`export … from` source, a `try` block with only a `finally`, an unprotected `catch` body, a plain string mention such as the `"x"` a computed `require(name)` later resolves — and so does anything the scan cannot lex with certainty, which disables optional classification for that package instance entirely. A reached file above the 4 MiB cap or one that will not read counts as uncertain without being read, and its own imports are never discovered. A reached file that contains no candidate name and no backslash is known to hold no occurrence and is not lexed, so only files that mention a candidate can leave doubt. The classification is textual, not an execution model: a `require()` a `try` block only defers to a callback still counts as guarded, so optional means no unguarded use was found rather than a guarantee that the package cannot crash. Optional names never appear under `warn` or `error` — they are carried in the closure result but not logged — and under `strict` they are logged after the undeclared ones, sharing the same 100-line budget, as

```text
BUNKO_OPTIONAL_IMPORT debug@4.4.3 imports "supports-color" only inside try/catch (src/node.js); treated as optional
```

and counted as failures. Use `strict` when the application must not depend on a probe degrading silently; use `error` to make genuine undeclared imports a CI failure without being blocked by probes such as the `try { require("supports-color") } catch {}` that `debug` ships. The key is a dependency-policy map entry, so a workspace root can set it in `bunko.defaults.deps` and members can override it. Targets sharing one closure under `sharedDeps` are governed by the strictest of their policies. The production strategy is unaffected: hoisted production installs resolve undeclared names the same way local development does.

Version 0.4.0 adds `deps.acknowledgedImports`, which lists findings that are already understood, so a dependency nobody is going to fix does not force the whole build back to `warn`:

```json
{
  "bunko": {
    "deps": {
      "strategy": "closure",
      "undeclaredImports": "error",
      "acknowledgedImports": [
        { "package": "@babel/core", "name": "@babel/preset-typescript", "reason": "optional TS preset probed at runtime" }
      ]
    }
  }
}
```

`package` is the importing package and `name` the imported one; both are exact package names, as in `deps.allowIgnoredScripts`. An optional `version` pins the acknowledgement to one exact SemVer importer version, so an upgrade surfaces the finding again instead of inheriting the exemption, and an optional `reason` is free text kept for review. Unknown keys, non-object entries, loose names and duplicate entries are rejected by `check-config` and by the build. A matching finding of either kind is not logged and does not count toward failure under `error` or `strict`; the closure logs one summary for findings that the selected policy would otherwise report (optional findings stay silent under `warn` and `error`):

```text
Acknowledged 1 undeclared import(s): @babel/core@7.27.7 -> @babel/preset-typescript
```

An entry that matches nothing in a closure/platform is reported as unused there, without failing the build. Platform-specific dependencies can make an entry unused on one platform but necessary on another; check all selected platforms before removing it:

```text
BUNKO_UNUSED_ACKNOWLEDGEMENT deps.acknowledgedImports: @babel/core -> @babel/preset-typescript matched no finding
```

Targets sharing one closure contribute the union of their lists. Acknowledgement adds no reporting-policy input to cache or plan keys, and findings replayed from a cached closure plan are filtered exactly like freshly projected ones. Normal source and layer identities still cover file bytes: editing package.json can invalidate application caching, and changes to a workspace package actually included in a dependency layer still change that layer. Stored closure-plan findings remain unfiltered for replay and auditing. Under `off` nothing is scanned, so neither line appears.

## Dependency source

`bunko.depsSource` (or `--deps-source`) selects how runtime dependencies enter the image. `install` (default) performs bunko's frozen Linux install from `bun.lock`. `vendored` packages the host-supplied `node_modules` tree of a standalone source-mode target as supplied, without a lockfile, and marks the image, report, SBOM and provenance accordingly. `bunko.nativeRequired` lists exact package names whose packaged instances must resolve a platform-constrained optional dependency on every target platform; it requires `vendored`. Both keys apply only to standalone (non-workspace) targets: set them in the target's own `package.json`; a workspace root's `bunko.defaults` rejects them. `vendored` rejects bundle/compile mode, closure strategy, `sharedDeps`, prepared dependency artifacts, `--supply-chain-policy ci`, `deps.allowIgnoredScripts`, `deps.undeclaredImports` and `deps.acknowledgedImports`. See [vendored dependencies](SOURCE_MODE.md#vendored-dependencies) and the [specification](SPEC.md#vendored-dependency-source).

## Bun runtime arguments

`bunko.runtime.args` is an array of arguments placed after the Bun executable and before the entry script. Use it for runtime flags such as `--smol` or runtime export conditions. Repeat `--runtime-arg=VALUE` to replace that array for an invocation; using `=` allows values beginning with `--`.

```sh
bunko build . --mode source --runtime-arg=--smol \
  --runtime-arg=--conditions=custom --push=false --oci-layout output
```

`bunko.args` remains application arguments after the entry script. Named entrypoints retain their CMD-based selection while Bun runtime arguments remain in ENTRYPOINT. Bun bundle and source modes append `--no-install` before the entry script. Compile mode embeds a restricted set of execution options through `--compile-exec-argv`; application `args` remain separate. See [compile runtime options](COMPILE.md#runtime-options). Runtime flags do not change bundler resolution decisions made while building bundle-mode code. Arguments are passed as argv entries, never evaluated by a shell. Diagnostics report their count, not their values.

Runtime arguments are validated before registry access. Bunko accepts supported runtime options, including value pairs such as `["--preload", "./preload.ts"]` or inline values such as `--conditions=custom`. Debugger options with optional values use the inline form (`--inspect=localhost:9229`) to avoid consuming the application path. Values beginning with `-` also require the inline form. Accepted value pairs and short aliases are normalized to `--flag=value`, so no value becomes a positional argument; diagnostic counts describe the normalized argv. Empty arguments, standalone scripts/subcommands, `--`, evaluation/print modes, help/version exits, and unsupported options are rejected. Use `bunko.args` for application arguments. Bun 1.3 and 1.4 have different runtime flag support; select a runtime that implements the configured options. Preload paths refer to files in the resulting image. Auto-install controls (`--install`, `-i`) and script-runner switches (`--bun`, `--if-present`) are outside the supported runtime option set. Debugger wait/break options intentionally delay application startup until a debugger attaches.

## Module-location diagnostics

Bundle and compile builds report `BUNKO_MODULE_LOCATION` warnings for loaded `import.meta.dir`/`__dirname`-style references; see [application compatibility](APPLICATION_COMPATIBILITY.md#module-relative-runtime-files) for what they mean. When a flagged file belongs to a dependency package, the build appends one hint naming the declared dependencies to add to `bunko.external`, so packages such as `@google-cloud/spanner` keep their module-relative `protos` directories in `node_modules` instead of being inlined with a build-host path.

`bunko.build.packageFiles` maps a package name to the paths inside it that it reads at run time, such as `{"google-gax": ["build/protos"]}`. bunko rewrites that package's module-relative references and literal `require.resolve` calls to `<workdir>/.bunko-packages/<name>@<version>` and ships the listed files there, once per version the bundle loads; an empty list rewrites the references without shipping a file; see [packages that read their own files](COMPILE.md#packages-that-read-their-own-files).

`bunko.build.moduleLocations` accepts `"warn"` (default) or `"error"`. With `"error"`, the build fails after listing the warnings and the hint, which makes CI catch relocated dependency files before the container dies on first use. `--module-locations warn|error` overrides the manifest for one invocation and is accepted by `build`, `resolve`, `apply`, `check-config` and `doctor`. The key merges through workspace `defaults.build` like other build settings; a source-mode member must clear inherited bundler settings with `"build": null`, while the invocation override is accepted in every mode because source mode produces no such diagnostics.

## Toolchain declarations

Bunko selects an already installed Bun binary using the existing PATH or `--bun-path` behavior. `bunko.toolchain.version` can require an exact supported Bun version; `bunko.toolchain.revision` can additionally require the exact revision string printed by that binary's `bun --revision` command. No version declaration downloads or provisions a toolchain.

An exact `packageManager: "bun@1.4.5"` also constrains the selection. Declarations must name a stable Bun `>=1.4.2 <1.6`; releases through 0.12.13 also accept Bun 1.3.13 and later 1.3 patches; compile/injection support additionally requires an exact verified runtime pin. Bun packageManager ranges, aliases and integrity suffixes are not supported. Other package-manager names do not select Bun. Workspace-root and member Bun packageManager pins must agree with the effective Bunko version requirement. Both root and member `engines.bun` ranges must accept the selected version.

`check-config` reports the declarations and their sources without requiring Bun execution. `doctor` and builds compare them with the selected local binary before dependency installation or base-registry access. A mismatch fails with a message naming the selected binary path and version, the declared version, revision or range, and the declaration source (`package.json#packageManager`, `bunko.toolchain.version`, `bunko.toolchain.revision` or `<member>/package.json#engines.bun`), so the user can decide between installing/selecting the required local binary and changing the declaration. Runtime compatibility with a custom base remains a separate check; declarations do not certify that base's embedded Bun version.

## Asset exclusions and permissions

Finder `.DS_Store` entries are automatically omitted at every depth in source directories, declared asset directories, `bunkodata` and external asset directories. They do not affect snapshot or asset content hashes, and no ignore pattern is needed. Other protected names retain their existing rejection rules; explicitly selecting a `.DS_Store` file as a required source input or external mapping is unsupported.

`bunko.assetExcludes` contains positive glob patterns relative to the selected project. It narrows files selected by `assets` and the automatic bunkodata selection. Excluding a directory excludes its descendants. Required build files remain available to bundle/compile processing; source mode rejects exclusions that would remove an entrypoint or required package/configuration scope. Excluded asset-only data does not enter the source snapshot or asset layer.

`bunko.assetMode` accepts `preserve` (default), `0444`, `0555`, `0644` or `0755`. The default preserves the executable classification and uses normalized 0644/0755 permissions, not arbitrary host permission bits. Explicit modes affect selected files; directories remain 0755. Special permission bits are unsupported. In source mode, declared assets remain at their original source positions while these exclusions and file modes apply there.

External asset mappings can set `exclude` and `mode` independently:

```json
{
  "bunko": {
    "assets": ["public"],
    "assetExcludes": ["public/private", "public/*.map"],
    "assetMode": "0444",
    "assetMappings": [
      {
        "context": "generated",
        "from": "data",
        "to": "/repo/data",
        "exclude": ["private", "**/*.map"],
        "mode": "0444"
      }
    ]
  }
}
```

Mapping exclusions are relative to the selected `from` directory; for a single file they match its basename. Explicit exclusions run before reading descendant file contents. Existing context, symlink, reserved-destination and collision rules remain in force. File modes participate in asset material/cache identity. A narrow [system font exception](FONTS.md) permits validated non-executable font data and notices below `/usr/share/fonts` and `/usr/local/share/fonts`; other reserved roots remain protected.

A mapping can name `image` or `url` instead of `context`, for a file that already exists in another image or for one published file with a known checksum:

```json
{
  "bunko": {
    "assetMappings": [
      { "image": "ghcr.io/OWNER/spannerdef:v0.6.1", "from": "/usr/local/bin/spannerdef", "to": "/app/bin/spannerdef", "mode": "0755" },
      { "url": "https://example.com/tool/v1.2.3/tool-linux-amd64", "sha256": "<64 hex characters>", "to": "/app/bin/tool", "mode": "0755" }
    ]
  }
}
```

Exactly one of `context`, `image` and `url` is allowed per mapping. `image` mappings accept `from`, `to`, `mode` and an optional `platform`; `url` mappings accept `url`, `sha256`, `to` and `mode`, and `sha256` is mandatory. `exclude` remains specific to context mappings. `image` references resolve per target platform and require a digest under `--reproducible`; `url` accepts HTTPS only and never sends credentials. Destination, mode, collision and font rules are identical to context mappings. `--asset-cache <dir>` selects where verified downloads and extracted image subtrees are kept (default `~/.cache/bunko/assets/v1`); `--no-local-cache` disables it, and `--offline` reuses cached downloads while rejecting image sources. See [image and URL asset sources](APPLICATION_COMPATIBILITY.md#image-and-url-asset-sources) for the full contract.


## Application CA certificates

`bunko.runtime.caCertificates` explicitly supplies public trust certificates for the application:

```json
{
  "bunko": {
    "runtime": { "caCertificates": ["certs/service-ca.pem"] }
  }
}
```

Select up to sixteen exact paths inside the project, with no symlink traversal. Source ignore and reserved-input rules apply. Each input must contain valid PEM certificates, with annotations allowed and private keys/other PEM blocks rejected. The combined bundle is limited to 1 MiB. Bunko writes it at `<workdir>/.bunko-ca/roots.pem` with mode 0444 and sets the image's `NODE_EXTRA_CA_CERTS` to that path. Bundle, source and compile modes can use it. The base's system certificate store is not modified, and a conflicting preexisting extra-CA environment path is rejected rather than silently discarded.

Runtime certificates are explicit application inputs, distinct from installer `.npmrc` trust and registry TLS configuration. Host trust is never automatically exported. If the same certificate file is explicitly selected for runtime trust, it is allowed as an application input even when also used by host transport. Source mode otherwise preserves that public source file under its normal context rules. Reports include the generated bundle path, digest and certificate count; provenance records its digest without host paths or certificate contents. Base path metadata is checked before adding the bundle, rejecting symlink/non-directory parents and incompatible destinations.

By default the runtime CA bundle extends Bun/Node TLS trust. For native programs that honor `SSL_CERT_FILE`, opt in with `runtime.systemCaTrust: true` alongside `runtime.caCertificates`. This additionally sets `SSL_CERT_FILE` to the packaged bundle, deliberately replacing any inherited base value. A conflicting explicitly configured `bunko.env.SSL_CERT_FILE` is rejected. The option must be boolean and requires at least one declared certificate path. It does not install a system store or change `SSL_CERT_DIR`; clients that ignore this environment variable need their own configuration. For [Go on Unix other than macOS](https://pkg.go.dev/crypto/x509#SystemCertPool), this overrides the certificate file location, while certificate directories are still considered. This environment setting applies image-wide, including the application itself when its TLS client honors `SSL_CERT_FILE`; it can replace public-root trust rather than merely add private roots. Supply the complete private and public roots every affected client needs; Bunko does not merge the base trust bundle or download public roots. `check-config` reports `runtimeSystemCaTrust`. `bun run test:runtime-ca-compile` builds and executes compiled images with a disposable private TLS endpoint on each selected Linux architecture. The server key is mounted only during execution, while the declared public CA is packaged in the image. The fixture exercises nonroot, read-only execution without external networking. Set `BUNKO_CLI` to a prepared JavaScript CLI to validate that exact distribution instead of source imports.

Image asset directories also omit incidental `.DS_Store` entries. Selecting a `.DS_Store` image path explicitly is unsupported. Offline diagnostic summaries list image and URL sources without inspecting their remote contents.

Native CA trust example:

```json
{
  "bunko": {
    "runtime": {
      "caCertificates": ["certs/roots.pem"],
      "systemCaTrust": true
    }
  }
}
```

Run `bun run test:native-ca` with Go, OpenSSL and Docker installed to build static Go TLS probes for both Linux architectures, package a gitignored generated asset, and verify positive and negative trust checks in read-only nonroot containers without external networking.

## Deeper offline checks

Use `bunko check-config . --deep --format text` to validate selected local assets and entrypoints before installing dependencies. It reuses the source walker and configured asset selection rules and reads font contents for local mappings. The deep walk is the build's own source walker over the build's own required inputs, so it inspects exactly the files a build would snapshot: excluded names such as `node_modules` and `.git`, `.bunkoignore` and source-mode `.gitignore` entries and asset exclusions decide what it sees. It reads every file it selects, so an input that cannot be read fails the check as it would fail the copy into a build's snapshot. The default depth does not walk the source tree at all. It creates no staging tree and does not fetch remote assets. Text output names and counts unchecked categories; `valid` covers only the chosen validation depth. URL/hash shape is checked, while remote contents, future generated outputs and runtime compatibility still require a build. See the [cookbook](COOKBOOK.md).

Deep checks do not accept build output, cache, signing or registry credential paths. Those invocation-specific exclusions and collisions are checked by the full build; keep custom output/cache directories outside the project or exclude them with `.gitignore`.

## Cancelling a CLI invocation

SIGINT and SIGTERM cancel CLI work with exit status 130 and 143 respectively. Bunko aborts registry/download requests, stops scheduling new work, signals its own child processes, and waits for them before disposing invocation scratch. A child that does not exit is killed after a short grace period. Cleanup commands have a bounded lifetime as well.

If work has not drained within ten seconds, the CLI exits and retains scratch rather than deleting paths that may still have active writers. SIGKILL cannot run cleanup. Published images/tags and already loaded images are not rolled back; cancellation is not a registry transaction. Library calls do not install process-wide signal handlers.

## Node runtime output

Bun-built applications can opt into Node execution with `runtime.kind: "node"` (or `--runtime-kind node`). Bundle and JavaScript source modes support glibc and musl; compile and runtime injection remain Bun-only. The build toolchain and dependency lock remain Bun. See [Node runtime support](NODE_RUNTIME.md).

## Dependency download concurrency

To reduce request bursts against a rate-limited npm registry or proxy, set `networkConcurrency` under `[install]` in the project (workspace root) `bunfig.toml`:

```toml
[install]
networkConcurrency = 8
```

This controls both build and Linux production installs. Without a project setting, `BUN_CONFIG_NETWORK_CONCURRENCY=8` provides an invocation override. An empty environment variable is treated as unset. Values must be integers from 1 to 65535. Neither form changes dependency or closure-plan cache identity. The limit is per installer, not global across `--jobs` or CI runners. See [application compatibility](APPLICATION_COMPATIBILITY.md#bunfigtoml) for precedence, retry behavior and cache semantics.
