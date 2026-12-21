# v0.14.0

`bunko merge-layouts <dir> <dir>... [--oci-layout DIR] [--repo REPOSITORY --tag TAG]` combines per-platform layouts from `bunko build --push=false --oci-layout` into one multi-platform image index, for builds that must run on a host of each platform (`build.aot`, native install-time builds, per-platform tests). Platform manifests and the artifacts attached to them keep their digests, and per-platform builds of one source merge into the index a single multi-platform build produces. The merge fails unless the inputs agree on the image name, the index annotations (including the base image index) and every `org.bunko.*` identity label, such as the source digest, bunko version and toolchain. Provenance, which attests each input's own index, is restated for the merged index with the original statements embedded. `--report` writes a `merge-layouts` report (`merge-layouts-report` version 1). Every image built from this version carries a new label, `org.bunko.config.digest`, the digest of the target's effective configuration including command-line overrides and excluding the platform; the merge compares it, since the source digest covers files only. The label changes image config digests relative to earlier versions, as the version label already does. See [merging per-platform builds](https://github.com/sakajunquality/bunko/blob/main/docs/OPERATIONS.md#merging-per-platform-builds).

`build.packageFiles` relocates bundled packages that read files relative to their own location, in bundle and compile mode. Such packages, for example gRPC clients that load `.proto` definitions from `path.join(__dirname, "../protos")` or from the directory of `require.resolve("<package>")`, could not be compiled: Bun inlines the build host's path, so bunko stopped the build with `Bundle contains a build snapshot path`, and compile mode rejects `bunko.external`. For each listed package, bunko rewrites its module-relative references and the literal `require.resolve` calls that target it to `<workdir>/.bunko-packages/<name>@<version>`, and copies the listed paths of the installed package there, as regular files and directories, in the application layer. Relocated references are no longer reported as `BUNKO_MODULE_LOCATION` or `BUNKO_PACKAGE_RESOLVE`. A listed package that the bundle does not load or a missing path fails the build. Every loaded version of a listed package has its own directory, so two versions of a dependency such as `google-gax` do not need to be aligned first; an empty list relocates a package that only mentions its location and ships nothing. The mapping is recorded as `buildParameters.packageFiles` and is part of the application cache key. In compile mode, the embedded build-path error and the module-location hint now name `build.packageFiles` and the packages to list, and the `BUNKO_PACKAGE_RESOLVE` advice mentions it. See [packages that read their own files](https://github.com/sakajunquality/bunko/blob/main/docs/COMPILE.md#packages-that-read-their-own-files).

`BUNKO_PACKAGE_RESOLVE` also recognizes calls through an alias of the module's own `require` (`const req = require`) and through parenthesized resolvers such as `(require).resolve("<package>")`, which were not reported before.

The `Bundle contains a build snapshot path` error now names exactly the packages whose installed path Bun embedded, all of them in one build, where it listed every package that mentions its location. It ends with a `"build": {"packageFiles": {...}}` value to start from, whose paths are those found next to the references (`path.join(__dirname, "../protos")` suggests `build/protos`) and in `require.resolve("<package>/<path>")` calls.

This change adds no persisted format and leaves the cache identity of builds without `build.packageFiles` unchanged.

A failed bundle now reports where Bun raised each error: `Bun build failed (exit 1): This require() expression will not be bundled because the argument is not a string literal (node_modules/express/lib/view.js:81:13)`. Before, only native packages were named, and finding any other computed `require()` meant re-running Bun's bundler by hand. For such a call outside a native package the message also names the two settings that accept it: `"build": {"allowUnresolved": [""]}` and `build.alias`.

Data imports may name a file inside an installed package, such as `import manifest from "katex/package.json" with { type: "json" }`; they were limited to relative paths. The file is embedded like a relative data import and must lie inside the build input; a package in `bunko.external` keeps the import for the runtime. A rejected data import now names the importing file, the specifier and the loader.

Bun loads the target of a literal `require.resolve("<package>/font.woff")` as a module, so a target that is not JavaScript failed with `Unsupported or invalid executable syntax`. The error now names the file, the call that passes it to `require.resolve` and the `build.packageFiles` entry that relocates it.

`build.aot` compiles the bundled JavaScript with an empty `tsconfig.json` instead of the project's. Bun's ahead-of-time compiler type-checks with the nearest `tsconfig.json`, and a project whose `compilerOptions.types` names a development package such as `bun-types` can fail there with TS2688, because the build tree installs production dependencies only. A failed AOT compile now quotes the compiler's first error and mentions the host libc requirement only when the output is about libc; it used to end every failure with that requirement.

This release adds a command, a build setting and an image label, so it is a minor version. It adds one persisted format, `merge-layouts-report` version 1, and changes no existing one. The packing identities (`tar-gzip-v4` on Bun 1.4, `tar-gzip-v5` on Bun 1.5) are unchanged; image config digests change because of the new `org.bunko.config.digest` label, and application cache entries from earlier releases are not reused because the builder identity is part of the key. The supported Bun range stays `>=1.4.2 <1.6`, and the CLI is prepared with Bun 1.4.5.

# v0.13.0

`build.alias` maps an exact module specifier to a project file that the bundler loads in its place, in bundle and compile mode. It lets an application stub a native addon or a development-only package that production never reaches, without a separate pre-bundling step. The mapping is recorded in the report's `buildParameters.alias` and is part of the application cache key. The compile-mode native addon error now mentions it. Native packages often load their platform binary through a computed `require()`, which Bun's bundler rejects before that check runs; when the failing file belongs to a package that ships a `.node` file or lists a platform-suffixed optional dependency, the `Bun build failed` error now names the package and gives the same advice (`build.alias`, or `bunko.external` in bundle mode).

`runtime.cpu: "modern"` (or `--runtime-cpu modern`) selects Bun's default, AVX2-requiring x64 release for compile mode and runtime injection. The default stays `baseline`, which runs on any x86-64 CPU. The non-baseline glibc and musl x64 archives are pinned for Bun 1.4.2, 1.4.4, 1.4.5 and 1.5.0 and verified like the baseline ones; the choice is recorded in runtime metadata and build parameters and changes the application cache key. arm64 targets are unaffected.

Bun 1.3 support is removed. The supported range is now `>=1.4.2 <1.6`: the CLI on Bun 1.3, a Bun 1.3 toolchain selected with `--bun-path`, and `packageManager: "bun@1.3.x"` declarations all fail before registry access, and the error names v0.12.13 as the last release that accepts Bun 1.3.13 and later 1.3 patches. The deprecation warning introduced in v0.12.12 is gone with it. The pinned Bun 1.3.13 runtime archive is dropped, so compile mode and runtime injection support Bun 1.4.2, 1.4.4, 1.4.5 and 1.5.0. CI and release preparation use Bun 1.4.5 where they used 1.3.13.

`BUNKO_PACKAGE_RESOLVE` now also covers Bun's `import.meta.require`, directly or through a variable initialized from it. Output already bundled by `Bun.build` for the bun target calls `__require.resolve("<package>")` through such a variable; those calls were not reported, and a compiled executable failed at startup instead. In compile mode, the embedded build snapshot path error no longer advises `bunko.external`, which compile mode rejects; it names the packages and points at `assets` / `assetMappings` or bundle and source mode.

The CLI no longer starts with the working directory's `bunfig.toml` and `.env` files applied. Bun loads them before the entry module runs, so a project being built could run a `preload` inside the CLI process or set variables reserved for the operator. Every launcher now passes `--no-env-file --config=/dev/null`: the setup, build and rebase Actions, the CLI container, and the npm package, whose executable is now the `bunko.sh` shell launcher that starts the unchanged `bunko.js`. Starting the release asset directly, `bun ./bunko.js …`, from a directory that holds `bunfig.toml` or a `.env` file Bun would load now exits 1 and prints the isolated command line, `bun --no-env-file --config=/dev/null bunko.js …`. `bunx` and `npm exec` still read the project's `.npmrc` and `bunfig.toml` to resolve the package before bunko starts; see `SECURITY.md`.

This release changes the supported Bun range, so it is a minor version. It changes no persisted format; the packing identities (`tar-gzip-v4` on Bun 1.4, `tar-gzip-v5` on Bun 1.5) are unchanged, and application cache entries from earlier releases are not reused because the builder identity is part of the key. The CLI is now prepared with Bun 1.4.5.

# v0.12.13

Builds now report `BUNKO_PACKAGE_RESOLVE` for bundled code that locates a package at run time with a literal `require.resolve("<package>")` or `require.resolve("<package>/<file>")`, in application code or a bundled dependency. A bundled package has no directory in the image, so such a call throws when it is reached, for example `Cannot find package 'google-gax' from '/$bunfs/root/bunko-app'` in compile mode; until now the build and `--verify-deterministic` passed and the failure appeared only when the container ran. The diagnostic is advisory by default, appears in the report under `locations.resolves`, is replayed on application-cache hits, and fails the build with `build.packageResolves: "error"`. Builtins, runtime externals and the declared dependencies of a fully shipped production tree are not reported. See [application compatibility](https://github.com/sakajunquality/bunko/blob/v0.12.13/docs/APPLICATION_COMPATIBILITY.md#module-relative-runtime-files).

With `build.aot`, the warnings of Bun's ahead-of-time compiler are kept with the application output. Every build, including one that reuses cached output, logs one line per warning and a summary such as `AOT compiler warnings (amd64): 27 × TS100058, 1 × TS100064`, and the image report carries them as `aotWarnings`. `build.aotWarnings` accepts `"error"` or a list of compiler codes such as `["TS100064", "TS100096"]` to fail the build on code paths that throw at run time. Bun's per-warning source excerpts are no longer printed, because for a minified bundle each one is the whole program on a single line. See [compiler warnings](https://github.com/sakajunquality/bunko/blob/v0.12.13/docs/COMPILE.md#compiler-warnings).

Two compile-mode errors say how to proceed. Named `entrypoints` in compile mode now suggest the single `"entrypoint"` form, or one target per entrypoint; a native `.node` addon in a compile-mode bundle no longer points at `bunko.external`, which compile mode rejects. The compile guide also states that `build.aot` can make a large server's executable bigger, that its expected benefit is startup time, and that `build.trim` may remove little once `build.aot` is enabled.

This patch changes no persisted format or cache identity. The supported Bun range is unchanged.

# v0.12.12

Compile mode accepts the experimental `build.trim` on a Bun 1.5 or later toolchain. It removes unused Bun and Node.js APIs from the executable and works for every target from any host; for `examples/compile` on linux/arm64 it reduced the compressed application layer from 78.87 MB to 41.97 MB. It is off by default and changes no existing cache key. See [compile mode](https://github.com/sakajunquality/bunko/blob/v0.12.12/docs/COMPILE.md#smaller-executables-experimental).

`build.aot` is a proof of concept for Bun 1.5's experimental ahead-of-time compiler in compile mode. Bun cannot cross-compile ahead of time, so bunko must run on Linux with the target architecture and libc; other hosts fail before compiling. It is off by default and changes no existing cache key. See [ahead-of-time compilation](https://github.com/sakajunquality/bunko/blob/v0.12.12/docs/COMPILE.md#ahead-of-time-compilation-proof-of-concept).

Bun 1.3 support is deprecated. Bun 1.3.13 and later 1.3 patches are still accepted, but every working command now writes one warning to stderr when the CLI runs on Bun 1.3 (a `warning` event under `--progress json`), and a build that selects a Bun 1.3 toolchain with `--bun-path` from a newer host logs the same notice. `--help`, `version` and stdout are unchanged. A later release will remove Bun 1.3 from the supported range; move to Bun 1.4.2 or later. Scripts that require an empty stderr on Bun 1.3 need to allow this line.

# v0.12.11

`--git-metadata-from DIR` reads the revision, source and dirty labels, and the Git-derived tag, from the checkout containing `DIR` instead of the build input. Use it when the input is staged outside the repository, such as a copied Next.js standalone tree for a vendored build: before, such a build carried no Git labels, and the revision label is reserved, so `--image-label` could not supply it. `DIR` is resolved through links first, and the dirty flag covers that whole checkout. Because the checkout is named explicitly, a missing checkout, `git` executable or revision fails the build instead of omitting labels, and combining the flag with `--git-metadata=false` fails before any target work. The build Action gains a matching `git-metadata-from` input, checked against the installed CLI's help. See [source mode](SOURCE_MODE.md) and [building in CI](CI.md).

The build Action's cache steps move to `actions/cache` v6, which runs on Node.js 24 instead of the deprecated Node.js 20. From this release's Action revision onward, the build Action requires Actions Runner 2.327.1 or later, including with the default `cache: none`, because the runner loads nested action manifests before evaluating their conditions. GitHub-hosted runners already meet this; update self-hosted runners first.

The CLI bundles ignore 7.0.18, tar-stream 3.3.0, yaml 2.9.1 and @babel/parser 7.29.14 with @babel/types 7.29.15. tar-stream 3.3.0 rejects PAX paths containing a null byte, so the base inspection record version moves to `base-inspect-v4`: each base is inspected once more on its next build, and older records become ordinary prune candidates. Layer packing does not use tar-stream, so image layers and their identities are unchanged. The CLI container keeps the Bun 1.4.5 base image, with the Debian snapshot advanced to 2026-12-16 for the fixed OpenSSL, glibc and shadow packages reported by the container scan.

Host Bun support widens to `>=1.3.13 <1.4 || >=1.4.2 <1.6`: Bun 1.5 is accepted, and the official Bun 1.5.0 Linux runtime archives are pinned for compile mode and runtime injection, with the 1.5.0 license notice. CI covers Bun 1.3.13, 1.4.5 and 1.5.0. The setup Action default and the CLI container stay on Bun 1.4.5. The npm package for this release declares the wider range; packaging earlier releases keeps theirs.

Bun 1.5 replaced its zlib, so a CLI running on Bun 1.5 or later compresses the same layer tar to different gzip bytes than on Bun 1.3/1.4. Such a host uses the `tar-gzip-v5` packing identity; Bun 1.3/1.4 hosts keep `tar-gzip-v4` and produce unchanged layers. The identity follows the Bun that runs the CLI, not the `--bun-path` toolchain. Moving the host across that boundary misses every cached layer once and changes generated layer digests while `diffId`s stay the same; entries of the other identity become ordinary prune candidates, and the `org.bunko.pack.format` label records which identity produced an image. Builds that must reproduce earlier image digests should stay on a Bun 1.3/1.4 host.

Bun 1.5 also loads a file once per import-attribute set. A file imported both through a data loader (`with { type: "text" }` and similar) and as an ordinary module is still rejected with the same error on every supported Bun, and macros in such a file are still rejected before execution.

Apart from the base inspection record version and the Bun 1.5 packing identity, this patch introduces no new persisted format or cache identity. The OCI audit's hardlink identity, runnable artifactType classification, optional document mediaType and nested manifest idle-timeout findings remain open.

# v0.12.10

With `runtime.kind: "node"`, the static guard now parses reachable files that have no extension or end in a dot, such as a `bin` script, `require("./lib/cli")` or a package `main` of `lib/main`, as JavaScript, because Node's CommonJS loader runs them as such. Before, such files were resolved but never scanned, so Bun API use in them passed the guard; a build that relied on that now fails with the guard's usual diagnostic. Their bytes are read from the packaged layer only when the resolver reaches them, and a reachable extensionless file larger than 64 MiB fails. A hardlink is classified by its own name and a symlink by its resolved target. Reachable files with any other non-JavaScript extension are still resolved but not parsed. See [Node runtime](NODE_RUNTIME.md#compatibility-boundaries).

The build Action adds `deps-strategy` (`production` or `closure`) and `deps-source` (`install` or `vendored`) inputs, mapped to `--deps-strategy` and `--deps-source`. Other values fail the step before the CLI runs, and an empty value leaves package configuration authoritative. `deps-source` requires an installed CLI that advertises `--deps-source` (0.12.8 or later). The inputs exist in the build Action from this release's tag onward; earlier Action revisions do not recognize them. See [building in CI](CI.md).

A new `test:vendored-native` smoke runner, also run by CI on native amd64 and arm64 runners, builds a lockfile-frozen pnpm install of sharp in vendored mode and resizes an image in each resulting container.

Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`; this patch introduces no new persisted format or cache identity and changes no bundled dependency. The OCI audit's hardlink identity, runnable artifactType classification, optional document mediaType and nested manifest idle-timeout findings remain open.

# v0.12.9

Builds no longer log `BUNKO_MISSING_BASE_LIBRARY` for a shared library that the image's own layers supply through the requiring file's `DT_RUNPATH`/`DT_RPATH`. Native packages such as sharp ship their companion library in a sibling package and load it with `$ORIGIN`; such a requirement is now reported as `provided-by-application` with `resolvedPath`. Ambiguous or over-limit RUNPATH metadata is not consulted and keeps the warning; this advisory never fails a build. Malformed ELF bounds are checked more strictly. The dependency cache policy moves to `deps-v2` because older records do not carry RUNPATH, so the first build after upgrading misses cached install and closure dependency layers once; vendored layers are unaffected. `check-base --requirements-report` now limits names and paths to 4,096 UTF-8 bytes.

With `runtime.kind: "node"`, the static guard accepts `Bun` presence tests on `globalThis`/`global` and on minified global aliases such as core-js's `i.Bun && typeof Bun.version`, so Next.js standalone trees whose browser chunks contain that detection build in source mode. It now rejects Bun API use through global-object aliases, destructuring, wrapped member bases, wrapped `require`/`import.meta` and grouped optional chains that are then called, all of which were accepted before. The recognized forms and limitations are listed in [Node runtime](NODE_RUNTIME.md#compatibility-boundaries).

Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`, and no bundled dependency changes. The build Action has no `deps-source` input yet. The OCI audit's hardlink identity, runnable artifactType classification, optional document mediaType and nested manifest idle-timeout findings remain open.

# v0.12.8

Source mode adds an opt-in dependency source, `depsSource: "vendored"` (`--deps-source vendored`). It packages a `node_modules` tree that the host build already produced, such as a Next.js `output: "standalone"` directory from a pnpm workspace or `pnpm deploy --prod` output, instead of installing from `bun.lock`. One capture serves every target platform. No install runs: the root `bun.lock` and `bunfig.toml` are excluded, install settings and the install cache are not read, and `--install-cache` is rejected. `bunko.nativeRequired` lists packages whose platform-constrained optional companion must resolve from every packaged instance on every target platform.

This is an explicit exception to the dependency trust boundary: the dependency bytes are host-supplied and not lock-verified, and inventory names, versions and licenses are self-reported. The image label `org.bunko.dependencies.origin=vendored`, the report (`images[].vendored`), the SBOM and provenance record the origin, and `--supply-chain-policy ci` rejects the mode. Bunko still verifies that the tree is self-contained (links stay below `node_modules` of the input), drops packages whose `os`/`cpu`/`libc` exclude the target, fails on remaining foreign-platform binaries and on complete private-key blocks below `node_modules`, and enforces entry and size limits. Bundle and compile modes, workspace targets, `sharedDeps`, the closure strategy, prepared dependency artifacts, install-script and undeclared-import allowances, and `why`/`closure-info` are rejected with it. Resolution of a native companion is not an execution check: run each native dependency in the final image on every platform. See [vendored dependencies](SOURCE_MODE.md#vendored-dependencies).

The default `depsSource: "install"` path, its cache identity and persisted formats are unchanged. Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`, and no bundled dependency changes. The build Action has no `deps-source` input yet; set `bunko.depsSource` in `package.json`. The OCI audit's hardlink identity, runnable artifactType classification, optional document mediaType and nested manifest idle-timeout findings remain open.

# v0.12.7

Bun 1.4.5 is validated as a host toolchain alongside 1.3.13, and compile mode and signed runtime injection add pinned official Bun 1.4.5 Linux archives next to 1.3.13, 1.4.2 and 1.4.4. Each new archive digest is checked against the official clear-signed checksum document. Bun 1.4.5 needs no behavior change: the `--libc=*` target-install policy introduced for Bun 1.4.4 applies to it unchanged, so dependency cache identity is unaffected on hosts that already ran 1.4.4.

The CLI container moves to the Bun 1.4.5 base image with the Debian snapshot advanced to 2026-11-25. The setup Action's `bun-version` default is now 1.4.5.

Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`; this patch introduces no new persisted format and changes no bundled dependency. The OCI audit's hardlink identity, runnable artifactType classification, optional document mediaType and nested manifest idle-timeout findings remain open.

# v0.12.6

Bun 1.4.4 is validated as a host toolchain alongside 1.3.13. Bun 1.4.4 filters optional packages by the host libc even when `--os`/`--cpu` are given, so target installs now pass `--libc=*` on Bun 1.4.4 and later, retaining both glibc and musl variants for target-base validation and inactive-addon selection. Dependency cache identity records this install policy on those hosts, causing a one-time cold dependency build there; hosts on earlier Bun versions keep their existing identity. Compile mode and signed runtime injection add pinned official Bun 1.4.4 Linux archives next to 1.3.13 and 1.4.2.

The CLI bundles ignore 7.0.14, tar-stream 3.2.2, yaml 2.9.1 and @babel/parser 7.29.9. The CLI container uses the Bun 1.4.4 base image with the Debian snapshot advanced to 2026-11-20, which picks up the fixed libbrotli1, apt and zlib1g packages reported by the scheduled container scan.

Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`; this patch introduces no new persisted format. The OCI audit's hardlink identity, runnable artifactType classification, optional document mediaType and nested manifest idle-timeout findings remain open.

# v0.12.5

Dependency installs accept `[install].networkConcurrency` in the root `bunfig.toml`, or `BUN_CONFIG_NETWORK_CONCURRENCY` when the project setting is absent. Empty environment values are treated as unset. This transport control does not change dependency or closure-plan cache identity; existing matching closure plans remain reusable.

Recognized transient download failures receive at most two retries with cancellation-aware backoff. Authentication, integrity, certificate, lockfile and unknown failures are not retried. Frozen-input mutations prevent retry while preserving redacted installer diagnostics. Complete HTTP 429 responses reported by Bun only as `HTTP 4xx` remain non-retryable; use the concurrency setting to reduce request bursts. Bun's own retries can extend the duration of each attempt.

Host Bun support and persisted formats remain unchanged. The truncated-response recovery fixture is verified with Bun 1.4.2; Bun 1.3.13 can continue internal retries instead of returning promptly. The reporter's private registry was not accessed.

# v0.12.4

## Breaking changes

- `--kind` now defaults to the host architecture, matching `--local`. On arm64 hosts the implicit target changes from linux/amd64 to linux/arm64. Explicit CLI, environment and manifest platform selections retain precedence. Select `--platform` explicitly when the kind nodes differ from the host.

## Fixes

- Missing prepared-base blobs identify the layout, digest and requested platform with recovery guidance, without changing the original base index identity.
- Kubernetes preflight failures show bounded, redacted diagnostics and record the exit status. Reports retain a safe summary without kubectl diagnostic output, and failed preflight still prevents publication.

# v0.12.3

This patch includes the previously merged build and deployment fixes: reject random build snapshot paths embedded in bundles, share verified base blobs across parallel targets, default local Docker loading to the host architecture, preflight Kubernetes before publication with configurable validation, and preserve original base image identity across prepared OCI layouts.

Documentation now distinguishes fresh base inspection from trusted local cache replay and describes the shipped runtime preparation/cancellation behavior. Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`; this patch introduces no new persisted format.

The subsequent OCI audit identified unresolved edge cases involving hardlinks, runnable descriptors carrying artifactType, omitted document mediaType fields, and nested manifest body idle timeouts. This documentation update does not fix those cases or claim complete OCI conformance.

# v0.12.2

This patch redacts credential-shaped data and random build scratch paths from CLI errors and failure reports. Native dependency diagnostics now recognize paired sharp-style `linuxmusl` and implicit glibc addon names using ELF requirements. Binaries remain included; advisory suppression requires a matching alternative for the base libc and does not prove runtime ABI compatibility.

Documentation clarifies supported parser syntax and measured performance, Bun compatibility ranges, compile assets/runtime arguments, and cache behavior. Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`; no new cache or image format migration is introduced.

# v0.12.1

This patch release hardens cancellation scratch retention, deferred import handling, cache identity/pruning safety, Docker credential matching and CI fixture reproducibility. Runtime-layer cache validation continues to authenticate the uncompressed DiffID while allowing equivalent compressed repacks, so a runtime descriptor digest can change without a runtime-content change.

# v0.12.0

Cache writes now use OS-backed crash recovery and leased staging. Local prune can explicitly reclaim old owned residue, while unknown layouts and references are retained conservatively. Packing identity is independent of CLI patch versions, with a one-time cold-cache transition from version-qualified keys. Records include diagnostic writer metadata; the optional root envelope uses a numeric layout-reader protocol. Remote `prune --keep-current` preserves the current packing format. Cache writers compare the stable record identity while ignoring diagnostic writer metadata. See [CACHE_RETENTION.md](CACHE_RETENTION.md) for rollback and accounting contracts.

The bundled syntax analyzer now uses Babel instead of the TypeScript compiler API, and the development typechecker is updated to TypeScript 7.0.2. Existing macro/data-loader, Node guard and diagnostic contracts are retained. See [PARSER.md](PARSER.md) for the maintenance window and measured size/scan tradeoff. Workspace narrowed-input fingerprints move to `member-inputs-v2`; this deliberately causes a cold cache for those inputs.

## Build preparation and dependencies

- Share authenticated runtime files across targets, cancel sibling preparation when one target fails, bound process-group draining and avoid unnecessary workspace snapshots.
- Move runtime syntax analysis from the TypeScript compiler API to Babel and update the development typechecker to TypeScript 7.0.2. The measured JavaScript artifact is approximately 76% smaller; the fixed syntax-scan corpus is approximately 1.6 times slower. See [PARSER.md](PARSER.md) for the measured tradeoff and parser maintenance window.
- Update Bun type definitions to 1.4.2 and the font-validation example to Canvas 1.0.9. Host Bun support remains `>=1.3.13 <1.4 || >=1.4.2 <1.5`.

## Compatibility and migration

- Existing managed caches are retained, but the new packing/policy identities cause a one-time cold-cache transition. Narrowed workspace fingerprints also change. Keep sufficient disk space during upgrade/rollback; do not expect every layer to remain warm across releases.
- Root cache envelopes use a numeric layout-reader protocol. Unknown namespaces or future records are unmanaged and prevent blob reclamation, preserving references older readers cannot understand. Legacy or ambiguous abandoned locks still require manual recovery.
- Registry `prune --keep-current` preserves current packing/plan formats. Provider-specific retention remains an external lifecycle policy.
- Isolated 0.10.0 and 0.11.0 source CLIs passed shared local/registry cache and report upgrade/rollback acceptance. Historical rebase/base-status checks validate metadata; runtime acceptance is separate.

## Format changes

- Unsupported rebase capsule and SBOM evidence revisions now produce typed, version-oriented diagnostics. `base-status` reports future capsules as `not-rebaseable` / `unsupported-format`, including when the selected base digest is current. Known security-bearing formats retain strict validation; these diagnostics do not change capsule or evidence writer shapes.
- Released ownership/evidence fixtures and an evidence reader rollback matrix document the supported boundary: ordinary v1 evidence remains readable by 0.9/0.10; degraded v2 evidence requires 0.11 or later.

# v0.11.0

This release adds compile-mode execution arguments and hardens credential handling, repository inputs, image execution, Node compatibility, rebase acceptance and cancellation.

## Compatibility and migration

- Supported host Bun versions are `>=1.3.13 <1.4 || >=1.4.2 <1.5`, with CI and verified runtime/compile pins for 1.3.13 and 1.4.2. Upgrade Bun 1.4.0/1.4.1 to 1.4.2, or retain bunko v0.10.0.
- Explicit image users must be canonical numeric `uid[:gid]`. Replace names such as `nonroot` with `65532:65532`. Named, signed and zero-padded base users fall back to the nonroot default.
- Bun bundle images now include `--no-install`, matching source images. Undeclared computed imports cannot download dependencies during image execution.
- Project npm credential expansion requires `BUNKO_NPM_*` names or exact operator permission through `BUNKO_NPM_CREDENTIAL_ENV`. Credentials must have a declared registry host scope. Existing `${NPM_TOKEN}` configurations need an explicit grant or a renamed variable.
- Resolve/apply targets must stay inside `--context`; trusted external targets require `--allow-external-context`. Project configuration symlinks are rejected. Git dirty-state metadata is omitted when status could execute configured filters or inspect submodules.
- Build/rebase Actions require bunko >=0.10.0 and <1, fail early with a version hint, and validate report schemas. Published setup-bunko v0.1.1 remains immutable and defaults to CLI v0.8.0; select the CLI version explicitly.

## Runtime and build behavior

- Compile mode accepts a validated subset of `runtime.args` through Bun's `--compile-exec-argv`, keeping application arguments separate and incorporating execution options into cache identity.
- Node builds accept portable guarded Bun references and inspect relevant runtime inputs. Runtime major metadata is checked against the selected base where supported. Bun diagnostics retain their existing policy boundary.
- Rebase checks Docker availability before publication, reports smoke failures with platform/exit information, permits a configurable image-load deadline, exposes attestation inputs in the Action, and avoids repeated source inspection for base-status.
- Keyless signing supports projected token symlinks, ignores an empty explicit environment token when selecting providers, and removes the obsolete GitLab token fallback.
- Container examples document signal handling, nonroot execution, read-only roots and writable temporary storage.

## Security and reliability

- Registry requests suppress Bun verbose fetch diagnostics so Authorization values do not appear in CI logs. Credential refresh is separated from ordinary in-flight lookup; offline credential validation and sensitive-file exclusions still run.
- Repository-selected npm variables and configuration paths are constrained before parsing. Git metadata disables execution-capable hooks/fsmonitor and skips unsafe status inspection.
- Child-process deadlines escalate uncooperative processes, cleanup receives a bounded grace period, and packing/decoding/copy operations observe cancellation.
- Registry writes have a separate 30-minute total attempt budget, configurable programmatically. Read-header limits do not abort a still-progressing upload after local source EOF. Failed writes retain publisher reconciliation instead of unconditional retries.
- Cache diagnostics identify confirmed dead local owners, cap lock waits and report crash residue; pruning preserves foreign-format closure plans under ordinary age/budget rules. Automatic lock recovery and cache layout redesign remain follow-ups.
- Release publication selects only the exact version's notes; privileged workflows narrow write permissions, disable lifecycle scripts during installation and share a checksum-pinned cosign installer. Third-party notices match the bundled parser version.

## Format changes and limitations

Oversized SBOM build evidence degrades with explicit omission counts rather than failing the build. Its v2 form is rejected by released 0.9.0/0.10.0 readers during `rebase --sbom`; use 0.11.0 to retain that evidence. Node rebase capsules require readers from 0.9.0 onward. See the persisted-format compatibility guide for rollback boundaries.

Runtime memory sharing, automatic cache lease recovery, stable per-layer cache identities, remote retention controls and historical format interoperability fixtures remain open work. This release does not add a general OS package scanner, automatic VEX decisions or broader live cloud-provider certification.

# v0.10.0

This release adds opt-in native AWS registry authentication with `--auth-source aws`. Private ECR supports environment credentials, Web Identity token files (the STS path used by IRSA), ECS/EKS container credentials and IMDSv2. ECR Public authorization is also implemented. Docker-compatible authentication remains the default; profiles and SSO continue to use a credential helper.

Private ECR publication now accepts its HTTP 201 PATCH responses while retaining final digest completion and blob verification. The change fixes a real upload failure found during acceptance.

GitHub OIDC acceptance passed both native Web Identity → STS → ECR and temporary environment credential paths with a dedicated repository-scoped role. Checks covered credential refresh, chunked uploads, digest-verified pulls, blob reuse, CLI builds and private-base inspection. Local tests also verified immutable-tag conflict handling. Deployed EKS IRSA/Pod Identity, EC2 IMDSv2 and ECR Public remain protocol-tested rather than live-certified. See [AWS acceptance](https://github.com/sakajunquality/bunko/blob/main/docs/validation/aws-registry-credentials.md).

Bun >=1.3.13 <1.5 remains supported in this release. The independently versioned setup-bunko v0.1.1 Action still defaults to CLI v0.8.0; select `version: v0.10.0` explicitly after publication.
