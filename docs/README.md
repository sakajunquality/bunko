# Documentation

New here? Start with the [README](../README.md) for a first build, then the [cookbook](COOKBOOK.md) or the [usage overview](USAGE.md).

## Start here

| Guide | What it covers |
| --- | --- |
| [Usage overview](USAGE.md) | Each workflow with runnable examples: workspaces, dependencies, caching, manifests, diagnostics |
| [Cookbook](COOKBOOK.md) | Configuration snippets organized by task |
| [Feature guide](FEATURES.md) | Features by area, with the guide for each |
| [Migrating from a Dockerfile](MIGRATING_FROM_DOCKERFILE.md) | Mapping Dockerfile instructions to bunko configuration |
| [Comparison with ko and BuildKit](COMPARISON.md) | Scope, and deliberate differences |

## Configuration and compatibility

| Guide | What it covers |
| --- | --- |
| [Configuration](CONFIGURATION.md) | `package.json.bunko`, workspace defaults, runtime arguments, asset policy |
| [Application compatibility](APPLICATION_COMPATIBILITY.md) | Data imports, dynamic imports, multiple entrypoints, asset mappings, trimming dependencies |
| [Compatibility and diagnostics](COMPATIBILITY.md) | Supported Bun versions and platforms, `doctor`, `check-config`, migration between releases |
| [Specification](SPEC.md) | The normative CLI and configuration contract |

## Build modes, runtimes and bases

| Guide | What it covers |
| --- | --- |
| [Compile mode](COMPILE.md) | Single-executable application images |
| [Source mode](SOURCE_MODE.md) | Source-preserving images, prebuilt output, vendored dependencies |
| [Node runtime](NODE_RUNTIME.md) | Running Bun-built applications on Node |
| [Alpine and musl](MUSL.md) | musl runtime configuration |
| [Runtime injection](RUNTIME_INJECTION.md) | Adding a signed Bun runtime to a custom base |
| [Base image capabilities](BASE_CAPABILITIES.md) | Checking what a base provides before a build |
| [Running with restricted permissions](RUNNING_IMAGES.md) | Runtime settings an image cannot enforce: read-only mounts, resource limits, seccomp |
| [System fonts](FONTS.md) | Packaging fonts for native renderers |

## Registries, CI and local development

| Guide | What it covers |
| --- | --- |
| [Registries](REGISTRIES.md) | Registry configuration, mirrors, and which providers are verified |
| [Registry authentication](REGISTRY_AUTH.md) | Credential sources for private bases and cloud registries |
| [Building in CI](CI.md) | The build Action, job summaries, the GitHub Actions cache |
| [CLI container](CLI_CONTAINER.md) | Running bunko in GitLab CI, Cloud Build and Kubernetes |
| [Local development](LOCAL_DEVELOPMENT.md) | Resolving manifests into Docker and kind |
| [Offline builds](OFFLINE.md) | Prepared bases and bounded offline operation |

## Caching, performance and operations

| Guide | What it covers |
| --- | --- |
| [Cache distribution and retention](CACHE_RETENTION.md) | Local and registry caches, trust boundary, pruning |
| [Performance](PERFORMANCE.md) | Cache correctness, context exclusions, measured costs |
| [Builder comparison](BUILD_COMPARISON.md) | Measurements against BuildKit on one fixture |
| [Operations](OPERATIONS.md) | Prepared dependencies, apply, layout publication, cache management |
| [Rebasing an image](REBASE.md) | Replacing a base without rebuilding |
| [Operating base updates](REBASE_OPERATIONS.md) | Discovering and applying base updates |
| [Telemetry](TELEMETRY.md) | Opt-in OpenTelemetry traces and metrics |

## Supply chain

| Guide | What it covers |
| --- | --- |
| [Supply-chain metadata](SUPPLY_CHAIN.md) | SBOM, provenance, signing, base checks |
| [Metadata and policy](METADATA.md) | Exporting metadata, producer policy, coverage limits |
| [Keyless signing](KEYLESS_SIGNING.md) | Signing with cosign and OIDC identities |
| [SBOM build evidence](SBOM_EVIDENCE.md) | Build evidence for SBOM consumers |

## Installing and upgrading

| Guide | What it covers |
| --- | --- |
| [Release distribution and setup Action](RELEASING.md) | Release assets, the setup Action and its version resolution |
| [npm distribution](NPM_DISTRIBUTION.md) | The `@sakajunquality/bunko` package |
| [Release provenance](RELEASE_PROVENANCE.md) | Verifying where a release artifact came from |
| [Release notes](RELEASE_NOTES.md) | Changes in each release |
| [Persisted format compatibility](FORMAT_COMPATIBILITY.md) | Which readers accept which formats across upgrades |
| [Roadmap](ROADMAP.md) | Direction and what is out of scope |

## For contributors and maintainers

| Guide | What it covers |
| --- | --- |
| [Contributing](../CONTRIBUTING.md) | Development setup and what a change needs |
| [Architecture](DESIGN.md) | The build pipeline and its trust boundary |
| [Source parser](PARSER.md) | The bundled parser and its update procedure |
| [Cache evolution proposal](CACHE_EVOLUTION.md) | Lock recovery and retention design |
| [Application acceptance](APPLICATION_VALIDATION.md) | The application fixture and how to run it |
| [Cross-device cache acceptance](CROSS_DEVICE_VALIDATION.md) | The cross-filesystem cache test |
| [Release checklist](RELEASE_CHECKLIST.md) | Maintainer steps for cutting a release |

## Project records

These are dated evidence, not guides. They describe the revision they tested and are not updated afterwards.

- [records/](records/README.md): review dispositions, audits and early validation reports
- [validation/](validation): per-release validation reports and raw measurements
- [archive/SPEC-v0.1.md](archive/SPEC-v0.1.md): the original proposal
