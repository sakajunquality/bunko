# Contributing to bunko

Issues and pull requests are welcome. Bunko is pre-1.0 and maintained by one person, so responses are best effort.

## Reporting problems

- **An application that fails to build or run.** Include the bunko and Bun versions, the build mode, the `package.json.bunko` configuration, and the output of `bunko doctor PATH`. A minimal reproduction is the fastest route to a fix.
- **A registry or CI problem.** Name the registry and how you authenticate. Remove tokens and private hostnames from logs.
- **A vulnerability.** Do not open a public issue. Follow [SECURITY.md](SECURITY.md).

For a larger feature, open an issue before writing code. The [roadmap](docs/ROADMAP.md) lists what is out of scope.

## Development setup

You need Bun `>=1.3.13 <1.4 || >=1.4.2 <1.6`. The unit tests also need Python 3, OpenSSL and `tar` on PATH; signed-runtime cases need `gpgv` and are skipped without it.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run check                      # typecheck and unit tests
bun run build                      # bundle the CLI to dist/bunko.js
bun dist/bunko.js --help

# Run the CLI from source against an example.
bun run dev build examples/hello --push=false --oci-layout .bunko-output/hello

# Run one test file, or one test by name.
bun test --timeout 15000 test/tar.test.ts
bun test --timeout 15000 test/tar.test.ts -t "pattern"
```

Unit tests (`test/*.test.ts`) need no Docker and no external credentials; they use loopback servers and an in-memory registry.

Smoke tests (`test/*-smoke.ts` and `scripts/validation/*`, run as `bun run test:<name>`) need Docker and network access. They create and remove their own registries, containers and image tags. `package.json` maps each script to its file. Runtime checks default to amd64 and arm64; set `BUNKO_SMOKE_PLATFORMS=linux/amd64` to restrict them, as CI does.

```sh
bun run test:build-smoke
bun run test:workspace-smoke
bun run test:closure-smoke
bun run test:resolve-smoke
bun run test:bundled-smoke
```

Two acceptance suites have their own guides: [completed-image acceptance](examples/image-acceptance/README.md) and [cross-device cache acceptance](docs/CROSS_DEVICE_VALIDATION.md).

## Code layout

- `packages/oci/`: registry-agnostic OCI primitives (blob store, deterministic tar packing, registry client, layouts, credentials).
- `packages/bunko/`: the CLI. `cli.ts` dispatches to one module per subcommand; `build.ts` drives the build pipeline.
- `build/`, `rebase/` and the root `action.yml`: the GitHub Actions.
- `container/`: the CLI container image.
- `docs/`: guides, with dated review and validation records under `docs/records/` and `docs/validation/`.

[Architecture](docs/DESIGN.md) describes the build pipeline and its trust boundary.

## What a change needs

- **Tests.** Add or update unit tests with the change. `bun run check` must pass; CI runs it on Linux and macOS across the supported Bun versions.
- **Documentation.** [docs/SPEC.md](docs/SPEC.md) is the normative CLI and configuration contract. When behavior changes, update it and the affected guide in the same pull request.
- **English.** Write documentation, code comments and review discussion in English. Non-English text belongs only in fixtures that test Unicode behavior.
- **Explicit failures.** Reject unsupported input with a clear error instead of falling back silently. A new CLI flag goes in the per-command allowlist in `packages/bunko/command-options.ts`, is parsed in `cli.ts`, and is validated in `config.ts` when it maps to `package.json.bunko`.
- **Stable identities.** Anything that enters a cache key, layer packing or an image label changes image identity. Call such changes out in the pull request, along with any change to a [persisted format](docs/FORMAT_COMPATIBILITY.md).
- **Dependencies.** Versions are pinned exactly. The distributed CLI bundles its dependencies, so adding one also means adding its license to `THIRD_PARTY_NOTICES.md`.
- **Commits.** Pull request titles follow Conventional Commits (`feat:`, `fix:`, `docs:`, `chore:`, `test:`); pull requests are squash-merged.

## Releases

Releases are cut by the maintainer. The process is in [RELEASING.md](docs/RELEASING.md) and the [release checklist](docs/RELEASE_CHECKLIST.md); do not bump the version or edit release notes in a feature pull request unless asked.

By contributing, you agree that your contribution is licensed under the [MIT license](LICENSE).
