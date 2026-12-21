# Roadmap

Bunko is pre-1.0. This page describes direction, not release dates, and it does not promise complete ko or BuildKit compatibility. What has shipped is in the [release notes](RELEASE_NOTES.md); the current scope is in the [comparison with ko and BuildKit](COMPARISON.md).

## Toward a stable release

- **Stable contracts.** Settle the CLI, `package.json.bunko` configuration, report formats and cache migration before 1.0. Until then, format changes and changed defaults are listed in the release notes and in [persisted format compatibility](FORMAT_COMPATIBILITY.md).
- **Real workloads.** Exercise released artifacts with standalone services, workspaces, and native or prepared dependencies. Fixture passes do not certify a particular framework; reports of applications that fail to build or run are the most useful input here.
- **Registry coverage.** Keep provider claims in the [registry matrix](REGISTRIES.md) matched to the credentials, platforms and policies that were actually tested, and add repeatable timeout, interrupted-upload and token-refresh scenarios.
- **Measured performance.** Measure cold, warm, source-edit and large-workspace builds with frozen toolchains, and optimize only where profiles show a material bottleneck. See [performance](PERFORMANCE.md).
- **Install, upgrade and rollback.** Exercise all three from a fresh consumer environment for each distribution channel.

## Scheduled maintenance

- Bun 1.3 support is deprecated since v0.12.12 and will be removed in a later release. See [compatibility](COMPATIBILITY.md).
- The bundled parser stays on Babel 7 until its legacy import-assertion handling is reviewed; that review is due before June 2027. See [source parser](PARSER.md).
- Each new Bun release line needs pinned runtime archives and runtime checks before the supported range widens.

## Proposals under discussion

- [Cache evolution](CACHE_EVOLUTION.md): lock recovery, leased staging and version-aware retention.
- [Build evidence for SBOM consumers](SBOM_EVIDENCE.md): follow-ups beyond the implemented evidence contract.

## Out of scope

General Dockerfile or LLB execution, arbitrary `RUN` steps, remote build workers, Windows hosts and broad target-platform expansion. [Rebase](REBASE.md) is limited to its documented Bun, libc and native compatibility gates; wider ABI transitions need workload evidence and a separate design.

The plan that led up to the 0.x releases is kept as a [historical record](records/ROADMAP_2026-09.md).
