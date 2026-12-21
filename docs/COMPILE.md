# Compile a Bun application into an image

Bunko's `compile` mode creates a Linux executable containing the application and Bun runtime, then puts it into an OCI image. Start with the runnable [compile example](../examples/compile). This is application compilation, separate from how the bunko CLI itself is distributed: the published CLI is bundled JavaScript and still requires Bun on the build host.

## Prerequisites and first build

Bunko generally accepts host Bun `>=1.4.2 <1.6`. Compile mode additionally requires the selected compiler to match an authenticated runtime archive; runtime archives are currently pinned to official Bun 1.4.2, 1.4.4, 1.4.5 and 1.5.0. Use one of those exact releases and GnuPG's `gpgv` for compilation. Other accepted host patches require a reviewed runtime pin before compile mode can use them. Linux and macOS build hosts are supported. Network access is needed for uncached base images and authenticated runtime assets. Docker is unnecessary for image construction; running the resulting container locally requires a container runtime.

```sh
bunx @sakajunquality/bunko@0.14.0 build examples/compile \
  --platform linux/amd64 \
  --push=false \
  --oci-layout /tmp/bunko-compiled-image \
  --verify-deterministic
```

Run from the repository root and choose an absent or empty output directory. The example declares `"mode": "compile"` in its `package.json`. For another application, select it on the command line with `--mode compile`, or add the configuration alongside the existing package fields:

```json
{
  "bunko": {
    "mode": "compile",
    "assets": ["data"]
  }
}
```

The [example README](../examples/compile/README.md) includes Docker archive export, loading, execution, and expected output. `--verify-deterministic` builds independent outputs and compares them; reproducibility across invocations also requires stable inputs, including a digest-pinned base. See [the reproducibility contract](SPEC.md).

## What gets compiled

Bunko bundles and validates the application first. It currently requires one emitted JavaScript entrypoint, then compiles that output with the selected host Bun compiler and an authenticated official Linux runtime supplied through `--compile-executable-path`. It verifies runtime archive digests and signed release checksums, and checks the compiled output's architecture and release revision evidence. The build report includes `compileRuntime` metadata. The host compiler remains part of the build trust boundary.

The image entrypoint runs the executable directly. A separately installed Bun command is unnecessary for that entrypoint, although the default base is still the version-matched Bun distroless image. Compilation does not automatically select scratch or remove Bun from an existing base.

## Platforms and libc

Targets are Linux amd64 and arm64. The default is glibc; `--runtime-libc musl` selects musl and, without an explicit base, the matching Bun Alpine image. The base must provide the correct loader and compatible shared libraries. A single executable is not a guarantee of static linking or independence from the operating system.

### x64 runtime build

On amd64, bunko embeds Bun's `baseline` release build by default. It runs on any x86-64 CPU but does not use AVX2. From bunko 0.13.0, `runtime.cpu: "modern"` (or `--runtime-cpu modern`) embeds Bun's default x64 release instead, which requires AVX2:

```json
{ "bunko": { "mode": "compile", "runtime": { "cpu": "modern" } } }
```

Choose `modern` when every machine that runs the image supports AVX2, which holds for Cloud Run, current EC2 and GCE instance types and GitHub-hosted runners; on a CPU without AVX2 the executable exits with an illegal-instruction error at startup. Keep `baseline` when the deployment hardware is unknown or includes emulated x86-64. The official `oven/bun` images ship the non-baseline build, so a compile-mode image on `baseline` and a bundle- or source-mode image on those bases do not run the same runtime build; set `modern` before comparing their performance. arm64 has a single build and ignores the setting.

For a registry build, authenticate first and replace the destination with your repository:

```sh
bunx @sakajunquality/bunko@0.14.0 build examples/compile \
  --platform linux/amd64,linux/arm64 \
  --repo ghcr.io/YOUR_USER/compiled-example --bare --tag demo
```

Each platform receives its own executable. Test each image on the intended architecture. See [Bun compatibility](COMPATIBILITY.md) for runtime verification and [Alpine/musl](MUSL.md) for base requirements. Bunko does not install OS packages into a base.

## Stubbing modules that compile mode cannot carry

An existing server often imports a native addon or a development-only package on a path that production never takes, and that import alone stops a compile-mode build. `build.alias`, added in bunko 0.13.0, replaces such a module with a file of your own while bundling, so no separate pre-bundling step is needed:

```json
{
  "bunko": {
    "mode": "compile",
    "build": { "alias": { "@napi-rs/canvas": "./stubs/throw.js", "vite": "./stubs/throw.js" } }
  }
}
```

```js
// stubs/throw.js
throw new Error("This module is not available in the compiled image");
```

A native package usually fails in one of two ways, and both errors name `build.alias`: bunko's own `Compile mode cannot package the native addon …`, or Bun's `This require() expression will not be bundled because the argument is not a string literal` when the package loads its platform binary through a computed `require()`. For the second, bunko appends the package name when the failing file belongs to a package that ships a `.node` file or lists a platform-suffixed optional dependency.

Each key is one exact specifier; add an entry per subpath that is imported. The stub runs only when its import is reached, so a lazily imported module fails at that call instead of at startup. This is a way to get a build working while the affected code moves elsewhere, not a compatibility guarantee: bunko does not check that the replaced module is unused. See [SPEC](SPEC.md) for the accepted keys and values.

## Packages that read their own files

Some dependencies locate data files next to their own modules at run time, typically `.proto` definitions: `path.join(__dirname, "../protos")`, or `require.resolve("<package>")` followed by a directory walk. A compiled executable has no `node_modules`, and Bun inlines the build host's path for `__dirname`, so bunko stops such a build with `Bundle contains a build snapshot path` and names the packages. `build.packageFiles` ships the files those packages read and points the code at them:

```json
{
  "bunko": {
    "mode": "compile",
    "build": {
      "packageFiles": {
        "@google-cloud/spanner": ["build/protos"],
        "@google-cloud/spanner-api": ["package.json", "build/protos"],
        "google-gax": ["build/protos"],
        "@grpc/grpc-js": ["proto"]
      }
    }
  }
}
```

Each listed package is relocated to `<workdir>/.bunko-packages/<name>@<version>`: its module-relative references and the literal `require.resolve` calls that target it become string literals for that location, and the listed paths are copied from the installed package into the application layer at the same location. The example is the set that the Cloud Spanner client reads; list what the build error names for your application, with the paths each package opens. The `Bundle contains a build snapshot path` error names every package whose installed path Bun embedded, in one build, and ends with a `"build": {"packageFiles": {...}}` value to start from: its paths are the ones bunko found next to the references, such as the `../protos` of `path.join(__dirname, "../protos")`. A package that only mentions its location, for example in a function the application never calls, is suggested with an empty list, which rewrites its references and ships nothing. When the bundle loads two versions of a listed package, each gets its own directory and its own copy of the listed paths. bunko cannot tell which files a package reads, so run the image and exercise those code paths: a file that is read but not listed fails at run time with `ENOENT`. The same setting works in bundle mode, where `bunko.external` remains the alternative. See [SPEC](SPEC.md) for the accepted values and limits.

## Assets and Bun's single-file features

Declared `assets` and `assetMappings` can add runtime files to the image; files that a dependency reads from its own directory are shipped with `build.packageFiles` instead, as described above. In the example, `Bun.file("data/message.txt")` reads a real file relative to the image working directory. The file is packaged alongside the executable; it is not embedded by the `assets` setting. Generate frontend output or other data before invoking bunko. See [asset configuration](CONFIGURATION.md#asset-exclusions-and-permissions) for exclusions, permissions, contexts, image sources, and verified URL sources.

Bun's own compiler supports more input forms than bunko currently exposes. In particular, bunko compiles its validated single JavaScript output rather than passing an arbitrary source tree directly to Bun's compiler. Do not assume a successful direct `bun build --compile` command will work unchanged through bunko.

| Input or feature | Compile-mode behavior |
| --- | --- |
| Ordinary bundled JavaScript/TypeScript | Supported when bundling emits one JavaScript entrypoint. |
| Literal dynamic imports | Supported when Bun includes them in that single output. |
| Declared runtime data files | Supported as image files; configure their runtime paths explicitly. |
| Runtime externals and native `.node` addons | Unsupported; use an appropriate bundle/source configuration. |
| HTML routes or builds emitting extra JS/CSS/assets | Rejected before compilation; use bundle mode. |
| Computed application imports, macros | Unsupported. |
| Multiple named entrypoints | Unsupported; use bundle mode. |
| Bytecode and external sourcemaps | Unsupported. |
| Bun runtime argument configuration | Execution-only subset embedded with `--compile-exec-argv`; application `args` remain separate. |

See [application compatibility](APPLICATION_COMPATIBILITY.md) and the [build contract](SPEC.md) for detailed input rules. A declared data file and an extra file emitted by the bundler are different cases: the former is explicitly packaged; the latter currently prevents compilation.

## Smaller executables (experimental)

Bun 1.5 added `--trim`, which removes the Bun and Node.js APIs the bundled program never calls. Bun labels it experimental. `build.trim` enables it from bunko 0.12.12; it is off by default, is accepted only in compile mode, and needs a Bun 1.5 or later toolchain, with an explicit error on an older one. It enters the application cache key only when enabled.

```json
{"bunko": {"mode": "compile", "build": {"trim": true}}}
```

Trimming works for every supported target from any host, like the rest of compile mode. It is decided from the bundled code: an API reached only through a computed name at run time may be missing, so run the image before relying on it.

The authenticated runtime, the release revision check and the ELF checks apply unchanged. For `examples/compile` on linux/arm64 with Bun 1.5.0, the compressed application layer measured 78.87 MB by default and 41.97 MB with `trim`; the trimmed build passed `--verify-deterministic` and ran as a container. Bunko's unit tests cover option validation only; the checked-in smoke tests do not build a trimmed image yet.

## Ahead-of-time compilation (proof of concept)

Bun 1.5 also added an experimental ahead-of-time compiler. `build.aot`, also from bunko 0.12.12, passes `--aot`, which compiles the bundled JavaScript to machine code at build time and leaves the JIT out of the executable. Like `build.trim`, it is off by default, compile-only, needs a Bun 1.5 or later toolchain, and enters the application cache key only when enabled. It has these limits:

- Bun's ahead-of-time compiler cannot cross-compile. Bunko must run on Linux with the target's architecture, and the build fails before compiling otherwise. The host libc must also match `runtime.libc`; Bun rejects a mismatch. A multi-platform build therefore needs one invocation per platform on a native host; [`bunko merge-layouts`](OPERATIONS.md#merging-per-platform-builds) then combines the per-platform layouts into one image index.
- The compiler runs with an empty `tsconfig.json`, not the project's: the bundled JavaScript needs no project setting, and `compilerOptions.types` entries such as `bun-types` name development packages that the build tree does not install. When the compile fails, the build error quotes the compiler's first error.
- Bunko compiles the bundled output, not the TypeScript sources, so type annotations do not inform the generated code.
- Bun documents behavior differences for ahead-of-time executables, including read-only built-in methods, interpreted `eval`, and slower steady-state throughput than the JIT for some servers. See [Bun's compatibility notes](https://bun.com/docs/compiler/compatibility).

The authenticated runtime, the release revision check and the ELF checks apply unchanged. For `examples/compile` built on a linux/arm64 host with Bun 1.5.0, the compressed application layer measured 35.03 MB with `aot` and 8.78 MB with `aot` and `trim` together, against 78.87 MB by default; both variants passed `--verify-deterministic` and ran as containers. linux/amd64 was exercised only under emulation (35.89 MB and 8.88 MB), musl hosts have not been exercised, and no checked-in smoke test builds these variants.

Those sizes come from a program of a few lines and do not carry over to a real server. The expected benefit of `aot` is startup time, not size: the generated machine code grows with the bundle and can outweigh the JIT it leaves out. One report for a server with about 27 MB of bundled JavaScript, built on a linux/amd64 host with Bun 1.5.0 and bunko 0.12.12, measured:

| Build | Executable | Application layer (compressed) | Time to ready |
|---|---|---|---|
| default | 177.9 MB | 84.8 MB | 624 ms |
| `trim` | 105.5 MB | 47.0 MB | 623 ms |
| `aot` | 226.9 MB | 107.7 MB | 112 ms |
| `aot` and `trim` | 226.5 MB | 107.5 MB | not measured |

There `aot` made the executable larger while starting about 5.5 times faster, and `trim` removed almost nothing once `aot` was enabled. Bunko passes both flags to Bun unchanged, so the combined effect is Bun's. Measure your own application with `trim`, with `aot` and with both before choosing: the combination that was smallest for the example was the largest here.

### Compiler warnings

Bun's ahead-of-time compiler warns about code it cannot fully compile, for example `TS100058` (a regular expression whose pattern is not a constant may be compiled at run time), `TS100064` (an import path that is not a constant throws at run time if the file is not in the executable) and `TS100096` (the build cannot follow every call of a `require()` created with `createRequire`). The last two describe paths that can throw in production.

From bunko 0.12.13, bunko keeps these warnings with the application output. Each build logs one line per warning, `TS100064 index.js:5:1 <message>`, followed by a summary such as `AOT compiler warnings (amd64): 27 × TS100058, 1 × TS100064`, and does so again when the application output comes from the cache. Positions refer to the bundled JavaScript, relative to the output directory; Bun's source excerpts are omitted because a minified bundle is a single line. The image report carries them as `aotWarnings`, with `total`, per-code `counts` and up to 100 `warnings`. Under `--progress json` the lines are ordinary log records.

`build.aotWarnings` decides whether they fail the build: `"warn"` (default), `"error"` for any warning, or a list of compiler codes.

```json
{"bunko": {"mode": "compile", "build": {"aot": true, "aotWarnings": ["TS100064", "TS100096"]}}}
```

The setting requires `build.aot` and is evaluated on cache hits too. Editing it in `package.json` changes the source snapshot like any other manifest edit, so the next build compiles again.

## Validation

The checked-in [compile smoke test](../test/compile-smoke.ts), run with `bun run test:compile-smoke`, checks deterministic compiled images, literal dynamic imports, declared runtime assets, architecture, and authenticated runtime revision by executing containers. [musl validation](MUSL.md#diagnostics-and-validation) also exercises compiled Alpine images. These require the repository's development dependencies and Docker in addition to the compiler prerequisites.

Run the example's actual container as well when changing its code or runtime assets. A successful compile alone does not establish that every runtime path, shared library, or application behavior works in the final image.

## Runtime options

Compile mode accepts `runtime.args` execution options such as `--smol`, `--no-install`, TLS trust flags and profiling flags. Bunko embeds them with Bun's `--compile-exec-argv` on the supported 1.4.2/1.4.4/1.4.5/1.5.0 toolchains. They are not appended as application arguments and are not a total-memory limit. For example:

```json
{ "bunko": { "mode": "compile", "runtime": { "args": ["--smol", "--no-install"] } } }
```

The compile subset excludes source loading/resolution, watch/inspect and environment-file options requiring external inputs. Values containing whitespace, quotes or backslashes are rejected rather than ambiguously splitting the embedded argv string. Profiling output needs a writable mounted directory such as `/tmp`. See [Bun executable options](https://bun.com/docs/bundler/executables).

The normalized embedded arguments participate in the application cache key. Existing provenance reports the argument count/digest without exposing values; compiled bytes and preserved application-layer digests bind those settings during rebase. No new rebase capsule field is required, and rebase cannot alter embedded flags without rebuilding.
