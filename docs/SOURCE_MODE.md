# Source-preserving images

rc.4 and later support `bunko build --mode source`. Bunko packages the sanitized source snapshot without invoking the bundler and installs the complete Linux production dependency tree with the frozen lockfile and scripts disabled. The immutable rc.3 distribution does not include this mode.

```sh
bunko build . --mode source --base oven/bun:1.3.13-slim \
  --push=false --oci-layout output/image
```

JavaScript/TypeScript files retain their names and relative positions. Dynamic imports, `import.meta.url`, CommonJS module locations and adjacent runtime data therefore resolve against the original source layout inside the image. TypeScript is transpiled by Bun at runtime. Package manifests and supported configuration files remain available. No bundling, minification, define substitution or source-map generation is performed; explicit bundler settings and invocation defines are rejected. Macros remain unsupported.

This mode packages the selected application context, not only statically reachable modules. Fixed exclusions include `.env*`, host `node_modules` (unless [vendored dependencies](#vendored-dependencies) are selected), Git metadata, `.npmrc`, `.docker`, `.aws`, `.config`, tool output/cache directories and explicitly excluded trust inputs. These rules do not identify every possible credential. Use `.bunkoignore` to reduce the source context, and keep runtime-imported packages in production dependencies. Development dependencies are not installed into the image. Bun starts with `--no-install` so missing runtime packages do not trigger automatic downloads.

Builds after rc.4 add fixed exclusions for `.ssh`, `.kube`, `.gnupg`, `.netrc`, `.terraform`, `id_rsa`, `id_dsa`, `id_ecdsa`, `id_ed25519`, `terraform.tfstate`, and `terraform.tfstate.backup` in all modes. Source mode additionally applies root and nested `.gitignore` rules. Git is not required: matching uses project-local patterns, including negation and directory rules, with case-sensitive paths. Global Git excludes, `.git/info/exclude`, and tracked-file state are not consulted. An excluded parent cannot be restored by a nested ignore file. `.bunkoignore` and fixed exclusions remain authoritative. Bundle/compile snapshots retain their existing `.bunkoignore` behavior.

Explicit `bunko.assets` selections override `.gitignore`, including ignored parent directories and nested rules. Only matched files and selected directory contents are included; ignored siblings stay excluded. `assetExcludes`, `.bunkoignore`, fixed credential/output/cache exclusions, symlink rejection and private-key scanning still apply. Missing asset patterns still fail. An ignored entrypoint or configuration input that is not explicitly selected as an asset fails before registry access. `check-config` reports `explicitAssetsOverrideGitignore` for source targets; it does not check generated asset availability. When a workspace invocation includes a source-mode target, the source policy applies to its shared snapshot. Each `.gitignore` must be a regular file of at most 256 KiB; all loaded rules are bounded to 4 MiB.

Source mode rejects files containing PEM private-key markers, including markers embedded in JSON strings. This is a conservative marker check, so examples containing those markers must also be excluded. The check scans the copied snapshot with bounded memory and never prints key contents. It does not detect arbitrary API tokens or every secret format. The immutable rc.4 release predates these additional protections.

For a workspace, the original workspace directory layout is preserved below `bunko.workdir` (default `/app`). The image working directory is the selected member's directory and its entry path includes the member path. All sanitized workspace source is retained, including sibling files needed by dynamic or relative references. The isolated production installation keeps its original root/member node_modules topology; peer versions and workspace links retain their context. Source-mode application cache identity uses the entire snapshot, including sibling data. Production dependency strategy is required; closure/sharedDeps relocation is rejected.

Named entrypoints preserve their original extensions and paths. As with bundle mode, a named-entrypoint image uses Bun as ENTRYPOINT and the selected source path plus application arguments as CMD; override CMD to select another reported entry path. Single-entrypoint images include the source path in ENTRYPOINT. `bunko.args` remains application arguments.

Configured source assets are already present at their original paths and are not packed twice. Explicit asset patterns are still checked; named external asset mappings remain a separate layer with collision checks. Source exclusions also apply to runtime data, so excluded required inputs cannot be restored implicitly. Installed native dependencies retain the target-platform checks and require an appropriate explicit base. This mode does not install system packages or certify every file in application source for ABI compatibility.

Runtime injection can supply a verified Bun runtime to an explicit compatible base in source mode. Offline source builds can repackage changed source when their production dependency layer and runtime inputs are already available locally, because no build-time dependency installation is needed. A missing dependency layer still fails before attempting an offline install.

## Vendored dependencies

`"depsSource": "vendored"` (or `--deps-source vendored`) packages a `node_modules` tree that the host build already produced, instead of installing from `bun.lock`. It suits npm or pnpm builds whose runtime output includes a traced dependency tree, such as `pnpm deploy --prod` output or a Next.js `output: "standalone"` directory. It is opt-in because it crosses bunko's dependency trust boundary: the dependency bytes come from the host build, no lockfile verifies them, and the operator is responsible for how the tree was produced and must not modify it while a build runs. The [specification](SPEC.md#vendored-dependency-source) is normative.

```json
{
  "name": "web-image",
  "bunko": {
    "mode": "source",
    "depsSource": "vendored",
    "entrypoint": "apps/web/server.js",
    "base": "node:24-bookworm-slim",
    "runtime": { "kind": "node", "node": "24" },
    "platforms": ["linux/amd64", "linux/arm64"],
    "nativeRequired": ["sharp"]
  }
}
```

What changes in this mode:

- No install runs. The root `bun.lock` and `bunfig.toml` are ignored and excluded from the snapshot and the image, changing them does not mark a Git checkout dirty, `patchedDependencies` files are not required, dependency specifiers in `package.json` are not resolved, and npm/bunfig install settings, `NODE_EXTRA_CA_CERTS`/`SSL_CERT_FILE` and the install cache are not read; `--install-cache` with a vendored target is an error.
- `node_modules` directories at any depth are packaged. Other fixed exclusions (`.env*`, `.npmrc`, `.git`, credential names) still apply inside them, and `.bunkoignore` applies; `.gitignore` rules do not apply below `node_modules`.
- Symlinks are allowed only inside `node_modules` and only when their resolved target is also inside a `node_modules` directory of the input. They are stored as relative links. Links to workspace packages, links leaving the input root, cycles and links to excluded paths fail; a dangling hoist link to an untraced package is dropped and reported.
- Paths below `node_modules` go to the deps layer and everything else to the application layer, so a dependency-only change reuses the application layer.
- A package is a directory at `node_modules/<name>` or `node_modules/@scope/<name>`, at any depth (nested `node_modules` and the pnpm store included). A `package.json` there must be a regular file (not a link or directory) with readable JSON and string or string-array `os`/`cpu`/`libc` fields; other `package.json` files inside a package are ordinary files.
- For each platform, packages whose `os`/`cpu`/`libc` exclude it are dropped with the links pointing at them, including links to directories that became empty (for example `current -> prebuilds/linux-arm64`). Any remaining Mach-O, Windows PE or other-architecture ELF file fails the build, in dependencies and first-party files alike; multi-prebuild `.node` packages keep only the target's build.
- Below `node_modules`, only complete private-key blocks fail the secret scan, not the bare PEM marker that PEM-parsing libraries contain.
- Undeclared-import and module-location analysis are not performed for the supplied tree. The image is labelled `org.bunko.dependencies.origin=vendored`, and the report, SBOM and provenance mark the dependencies as vendored and not lock-verified.

`nativeRequired` names packages whose native companion must be present. For every packaged instance, bunko resolves its platform-constrained `optionalDependencies` through the packaged links and fails when none resolves for a target platform. That is a resolution check only. It does not show that the native code loads or that every companion file and shared library exists, so always run each native dependency in the final image on every platform.

### Next.js standalone output from a pnpm workspace

1. Set `outputFileTracingRoot` to the workspace root, so the traced tree contains the hoisted `node_modules/.pnpm` store and every link stays inside the standalone directory. Bunko rejects links that leave the input root.
2. Make the trace include every target architecture's optional native packages, not only the build host's. For pnpm, list the target platforms in `supportedArchitectures` (for example `os: ["linux"]`, `cpu: ["x64", "arm64"]`, `libc: ["glibc", "musl"]`) before installing. When the host build itself loads native packages (for example image optimization during `next build` on macOS), include `current` alongside the Linux targets (`os: ["current", "linux"]`, `cpu: ["current", "x64", "arm64"]`, `libc: ["current", "glibc", "musl"]`); the platform filter then omits the host's own packages from each Linux image. Alternatively, run the host build on Linux. For Next.js, add the per-platform packages to `outputFileTracingIncludes` because the tracer follows only the files the host build loads. Some packages keep per-platform prebuilds inside one package directory; include those directories too.
3. Write a bunko runtime `package.json` at the root of the standalone directory with `mode: "source"`, `depsSource: "vendored"` and the server entrypoint, for example `apps/web/server.js`. Copy `public` and `.next/static` into the standalone tree as Next.js documents. `.gitignore` never hides anything below `node_modules`, so traced links in an ignored `.next/node_modules` are packaged either way, but it does hide first-party output: if a `.gitignore` in the copied tree ignores `.next`, select it with `"assets": ["apps/web/.next"]` to package its other files. Do not select individual `node_modules` paths as assets; that is an error.
4. Declare native packages in `nativeRequired`. A tree with a Linux native addon needs an explicit `base` that provides the addon's shared libraries (bunko refuses native dependencies on the default distroless base); the official `node:24-bookworm-slim` image above is one, and its Node path is inferred, while a custom Node base also needs `runtime.nodePath`. Then build: `bunko build path/to/standalone --platform linux/amd64,linux/arm64 --push=false --oci-layout ./image` (or `--repo <registry>/<name>` to publish).
5. The staging directory usually lies outside the repository, where bunko finds no checkout and adds no Git labels. Pass `--git-metadata-from .` from the repository (the build Action's `git-metadata-from` input) to label the image with the checkout's revision, source and dirty state.
6. Run a real operation of each native dependency, such as decoding one image with an image-processing package, in the final image for every platform before promoting it.

`bun run test:vendored-native` exercises this path with a real native dependency. It copies the `test/fixtures/vendored-native` application into a temporary directory and installs it with a pinned pnpm and `--frozen-lockfile` from the fixture's `pnpm-lock.yaml`, which pins sharp, its transitive dependencies and the Linux x64 and arm64 glibc prebuilds (`supportedArchitectures` in `pnpm-workspace.yaml`) with integrity hashes. Install scripts are disabled, and npm and pnpm run with only `PATH` inherited: HOME, the XDG directories, empty npm user and global config files, the cache and the store are all temporary, so no user, global or inherited npm/pnpm configuration or credentials are read. `bun test/vendored-native-smoke.ts --update-lock` regenerates the lockfile with the same isolation. The runner builds it with `depsSource: "vendored"`, `nativeRequired: ["sharp"]` and a digest-pinned `node:24-bookworm-slim` base, and checks from the report that sharp resolved the target's `@img/sharp-linux-*` and `@img/sharp-libvips-linux-*` companions, that the other architecture's companions were omitted, and that `libvips-cpp` is `provided-by-application` with no `BUNKO_MISSING_BASE_LIBRARY` warning. It then loads each image into Docker and resizes a generated PNG as UID 65532 with a read-only root filesystem and no network. It needs Docker and network access to the public npm registry and Docker Hub; `BUNKO_SMOKE_PLATFORMS` selects the platforms, `BUNKO_SMOKE_SKIP_DOCKER=1` stops after the build and report checks, and `BUNKO_CLI=dist/bunko.js` selects the bundled CLI. CI runs it on native amd64 and arm64 runners.

`--verify-deterministic` confirms that packaging one captured tree is deterministic. `--reproducible` describes byte reproducibility of the image, not the ability to recreate the dependency tree; keep the host build that produced the tree reproducible separately.

## Runtime validation

The generic application fixture passed in source mode on Linux amd64 and arm64 on 2026-09-08. Both platforms ran migrations and a worker against a disposable PostgreSQL database, served HTTP/static content and module data, loaded the native xxhash addon, and drained an in-flight request during shutdown as a nonroot user with a read-only root filesystem. CI repeats the source-mode fixture on Linux amd64. This fixture does not certify unrelated external applications.

A gitignored frontend output can be packaged directly, without a separate context or copy:

```json
{ "bunko": { "mode": "source", "assets": ["dist"], "assetExcludes": ["dist/**/*.map"] } }
```

Build the frontend first, then run `bunko build .`. An exact file or glob such as `dist/build.json` or `dist/**/*.js` also works.

Bun bundle images also pass `--no-install`. Missing computed imports must fail locally instead of downloading packages at container startup. Package every runtime dependency during the build. Node images do not receive Bun flags.
