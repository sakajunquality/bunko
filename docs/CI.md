# Building in CI

Install bunko with the [Marketplace setup Action](https://github.com/marketplace/actions/setup-bunko), configure registry authentication explicitly, then run the build Action. The build Action lives at `sakajunquality/bunko/build`; pin each Action to a reviewed commit in its own repository.

```yaml
permissions:
  contents: read
  packages: write
steps:
  - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
    with:
      persist-credentials: false
  - uses: sakajunquality/setup-bunko@c46eb7583bdf5cf5c77895399e421199e3f27b9c # v0.3.0
    with:
      version: v0.13.0
      bun-version: 1.4.5
  - uses: sakajunquality/bunko/build@41942bf07fb0bca669a6f9a60adfaa6bf0b9954e # v0.13.0
    env:
      GITHUB_TOKEN: ${{ github.token }}
    id: image
    with:
      path: .
      repo: ghcr.io/${{ github.repository_owner }}/applications
      platforms: linux/amd64,linux/arm64
      push: 'true'
      auth-sources: github
      targets: |
        services/api
        services/worker
```

For pull requests without publication, omit `repo`, `push` and write permissions. The default is `push: 'false'`, and the Action exports a local OCI layout. Upload `${{ steps.image.outputs.layout }}` and `${{ steps.image.outputs.report }}` with your artifact retention policy. Reports may be absent for failures before build preparation; upload with an explicit missing-file policy. A re-run on the same runner path replaces an earlier report atomically; a failure before report creation leaves the earlier file, so the process exit code is authoritative: neither an existing file nor a success status proves this invocation succeeded. Build scripts do not require a Docker daemon. The authentication example passes the workflow token explicitly to the opt-in GitHub source.

The `images` output is a JSON array containing every selected target, its root digest and a published reference when available. `digest` and `reference` are populated only for exactly one target; they are empty for multi-target builds. `report` points to the detailed build report. `image-refs` is the successful immutable reference file for published builds. `layout` is set for local-only builds or when `export-layout: 'true'` is requested. `cache-hit`, `cache-key` and `cache-matched-key` describe the GitHub Actions cache when `cache: github` is set. Publishing without layout export avoids writing an exported layout; build-time base filesystem validation still reads the selected base layers. Failed builds expose no successful image outputs; the report, when written, retains the underlying failure/partial-publication state.

Inputs include comma-separated `platforms`, and newline-separated `targets`, `tags`, `cache-from` and `asset-contexts`. `base`, `base-layout`, `runtime-inject`, `mode`, `cache-dir`, `cache-repo`, `cache-write`, `install-cache` and `image-user` map to their CLI counterparts, and `bare: 'true'` passes `--bare` (exactly one target). `report` selects the build report path instead of the default file in the runner temporary directory; the `report` output returns whichever path was used, and CLI 0.1.0 refuses an existing file; 0.1.1 replaces a recognizable prior Bunko report while protecting other existing files. The `install-cache`, `bare`, `image-user` and `report` inputs require an Action commit that includes them. `deps-strategy` (`production` or `closure`) and `deps-source` (`install` or `vendored`) map to `--deps-strategy` and `--deps-source`. Both inputs require the v0.12.10 build Action shown above or a later revision; an older revision does not recognize them. Any other value fails the step before the CLI runs, and an empty value leaves `bunko.deps.strategy` and `bunko.depsSource` in package configuration authoritative. `deps-source` also requires bunko >=0.12.8; the Action checks that the installed CLI's help advertises `--deps-source` before building and names the input to omit otherwise. A vendored build packages the `node_modules` tree already present under `path`, so produce it in an earlier workflow step; see [vendored dependencies](SOURCE_MODE.md#vendored-dependencies). `git-metadata-from` maps to `--git-metadata-from`; it requires an Action revision that includes it and bunko >=0.12.11, checked the same way; set it to the checkout (for example `.`) when `path` is a staging directory outside the repository. `cache`, `cache-key` and `cache-restore-keys` configure [the GitHub Actions cache](#the-github-actions-cache) and reach no CLI option. Use package configuration for application settings and the CLI directly for options outside the Action's input surface. No input is evaluated by a shell. Setup and build are separate steps so credential helpers and `gpgv` can be installed explicitly when required.

## One job per platform

When each platform has to be built on a host of that platform, for example with `build.aot`, build single-platform layouts in a matrix and merge them in a final job. `merge-layouts` verifies that the layouts are builds of the same image; see [merging per-platform builds](OPERATIONS.md#merging-per-platform-builds).

```yaml
env:
  BUNKO_VERSION: vX.Y.Z # a release that has merge-layouts; the same in every job
  IMAGE: ghcr.io/OWNER/APP # lowercase
jobs:
  build:
    strategy:
      matrix:
        include:
          - { runner: ubuntu-24.04, platform: linux/amd64, name: amd64 }
          - { runner: ubuntu-24.04-arm, platform: linux/arm64, name: arm64 }
    runs-on: ${{ matrix.runner }}
    permissions:
      contents: read
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1
        with:
          persist-credentials: false
      - uses: sakajunquality/setup-bunko@c46eb7583bdf5cf5c77895399e421199e3f27b9c # v0.3.0
        with:
          version: ${{ env.BUNKO_VERSION }}
          bun-version: 1.5.0 # build.aot needs Bun 1.5 or later
      - run: bunko build . --platform ${{ matrix.platform }} --push=false --oci-layout "$RUNNER_TEMP/layout" --sbom --provenance
      - run: tar -C "$RUNNER_TEMP" -cf "$RUNNER_TEMP/layout.tar" layout
      - uses: actions/upload-artifact@v4
        with:
          name: layout-${{ matrix.name }}
          path: ${{ runner.temp }}/layout.tar
  merge:
    needs: build
    runs-on: ubuntu-24.04
    permissions:
      contents: read
      packages: write
    steps:
      - uses: sakajunquality/setup-bunko@c46eb7583bdf5cf5c77895399e421199e3f27b9c # v0.3.0
        with:
          version: ${{ env.BUNKO_VERSION }}
      - uses: actions/download-artifact@v4
        with:
          path: layouts
      - run: for name in amd64 arm64; do mkdir "$name" && tar -C "$name" -xf "layouts/layout-$name/layout.tar"; done
      - run: bunko merge-layouts amd64/layout arm64/layout --repo "$IMAGE" --tag "${{ github.sha }}" --auth-source github
        env:
          GITHUB_TOKEN: ${{ github.token }}
```

`merge-layouts` is available from the release after v0.13.0, and every job has to use the same CLI version, because the merge compares the bunko version of the builds. The repository name must be lowercase, which `github.repository` does not guarantee. The layouts travel as tar archives so that they arrive exactly as written; artifact upload does not preserve file permissions. Pin the upload and download Actions to commits as the other examples do. The build Action builds every platform in one job and has no merge input; use the CLI as shown.

## Job summary

The build Action appends a `### bunko build` section to `$GITHUB_STEP_SUMMARY`: the CLI version and the built target(s), a per-phase table of completed timings (one row per phase, summed across runs, slowest first, with a platform column when the build covers more than one platform), then one line each for cache status per kind, generated layer sizes with the stored total, and publication counts with uploaded bytes and elapsed time, followed by the published immutable reference when the build published one. Multi-target builds get one block per target. This replaces the per-workflow `jq` steps that read the same numbers out of the report.

The `## Bunko build` table of targets, digests and published references that the Action already wrote is retained above the new section on successful builds.

The section is rendered from the build report, so it is also written when the build fails and a report exists; a failed report adds the error and the targets that were not built. A missing, oversized or unparsable report degrades to a single note. Summary rendering never changes the result of the job: a step summary that cannot be written is reported on stderr and the build result stands.

Report strings are application-controlled, so the Action bounds and rewrites them before rendering. Build and command failure reports also redact credential-shaped text and random Bunko scratch roots before they are written. Free-form values (target names, phase names, cache reasons, error text) are cut to 200 characters (a token extending beyond the redaction window is omitted entirely), Markdown structure characters are escaped so a report cannot inject a link, image or heading, and row counts are bounded (40 phase rows per target, 20 cache and layer kinds per line, 50 targets); the rendered section is then held below GitHub's 1 MiB step summary limit and says so when it was cut short.

Free-form values also pass through the same credential scrubbers the CLI uses for installer output: URL userinfo (`scheme://user:password@host`) and URL query strings are replaced, `Authorization`, `Bearer` and npmrc credential values are masked, and known npm and GitHub token shapes are replaced, plus credential-bearing query keys (`token`, `access_token`, `sig`, `signature`, `key`, `password`, `secret`, `authorization`) in URLs written without a scheme. Registry hosts, repositories, digests and references are kept as-is. This is a scrub of known credential shapes in report content, not a guarantee about arbitrary text: no environment variable or Action input is ever read into the summary, and the report file itself remains unredacted for the artifact upload.

Set `summary: 'false'` to write nothing to `$GITHUB_STEP_SUMMARY`. The default is `'true'`, and nothing is written outside GitHub Actions, where `GITHUB_STEP_SUMMARY` is unset. The input requires an Action commit that includes it.

To export telemetry, set `otel: 'true'` and configure the supported `OTEL_*` environment variables on the build step. Keep authenticated exporter headers in secrets and use HTTPS. No telemetry is enabled just because environment variables are present. See [telemetry](TELEMETRY.md).

On GitHub Actions, set `cache: github` and the build Action persists the managed cache itself; see [the GitHub Actions cache](#the-github-actions-cache) below. On other providers, persist a local `cache-dir` with your CI cache service, or use explicit registry cache repositories. A registry cache carries the closure plan index as well as the layers, so a fresh runner reaches the warm dependency-closure path from `cache-repo` alone and restoring `cache-dir` is an optimization rather than a requirement; the CI cache service is still worth using for `install-cache`, Bun's package download cache. Persist `install-cache` separately for package downloads; in CLI 0.1.1 its default is `${XDG_CACHE_HOME:-~/.cache}/bunko/install/v1`. Inputs are not shell-expanded, so write cache paths without `~`, for example `${{ runner.temp }}/bunko/cache`. Cache keys should separate operating systems and Bun versions; Bunko validates its own content keys before reuse. Do not expose write credentials to untrusted pull requests. Use provider OIDC login steps for Artifact Registry or ECR, or a Docker Hub access token via `docker login`; see [registry authentication](REGISTRIES.md). Provider helper binaries are the workflow's responsibility.

Replacing a Dockerfile and docker/build-push-action is covered instruction by instruction in [migrating from a Dockerfile](MIGRATING_FROM_DOCKERFILE.md).

The dedicated setup-bunko v0.3.0 Action defaults to CLI v0.13.0 and Bun 1.4.5. Its version is independent of the CLI; an explicit `version` selects another published release; `version: latest` opts into the latest stable release with concrete-tag verification. It verifies checksums and signed provenance by default and requires `gh`. An optional `source-commit` constrains the attested source; leave it unset when changing CLI versions unless you also select the matching source digest. The existing `sakajunquality/bunko@...` entry point retains its automatic version resolution and provenance verification enabled by default on new revisions. See [setup inputs](RELEASING.md#use-the-setup-action), [compatibility behavior](RELEASING.md#existing-setup-entry-point), and [release provenance](RELEASE_PROVENANCE.md).

## The GitHub Actions cache

`cache: github` makes the build Action restore the managed cache directory before the build and save it afterwards, so no workflow has to hand-write an `actions/cache` step. It replaces this:

```yaml
- uses: actions/cache@55cc8345863c7cc4c66a329aec7e433d2d1c52a9 # v6.1.0
  with:
    path: ~/.cache/bunko
    key: bunko-${{ runner.os }}-bun${{ env.BUN_VERSION }}-${{ hashFiles('bun.lock', 'apps/backend/package.json') }}
    restore-keys: |
      bunko-${{ runner.os }}-bun${{ env.BUN_VERSION }}-
- uses: sakajunquality/bunko/build@<commit>
  with:
    path: apps/backend
```

with this:

```yaml
- uses: sakajunquality/bunko/build@<commit>
  id: image
  with:
    path: apps/backend
    cache: github
```

The default key is `bunko-<runner.os>-<runner.arch>-<installed bunko version>-<hash>`, where the hash covers `<path>/bun.lock`, `<path>/bun.lockb` and every `<path>/**/package.json` outside `node_modules`. The restore keys fall back to the same prefix without the hash, so a manifest change still starts from the previous run's cache. `cache-key` sets an exact key instead, and `cache-restore-keys` (one prefix per line) replaces the default fallback. Cache keys are limited to 512 characters and may not contain commas or whitespace. The Bun runtime version is deliberately not part of the key: Bunko validates its own content keys before reuse, so entries a Bun upgrade invalidated miss instead of being reused, and the package download cache stays shared. Put it in `cache-key` when you want separate entries per Bun version.

The cached directories are the managed root, `${XDG_CACHE_HOME:-~/.cache}/bunko`, plus any `cache-dir` or `install-cache` directory outside it. The root always participates: `cache-dir` moves only the layer cache, while the Bun package download cache (`install/v1`), the image/URL asset cache and the verified runtime download cache stay under the root regardless. A `BUNKO_CACHE_DIR` in the job environment is resolved the way the CLI resolves it, so an environment-selected layer directory is persisted as well.

Three outputs make the result visible, and the Action logs one `bunko cache: hit=… key=… restored-from=…` line: `cache-hit` is `true` only for an exact key match and `false` for a prefix match or a complete miss, so `== 'false'` is a usable test; `cache-key` is the key that was restored and saved; `cache-matched-key` is what actually matched, the key itself or a restore-key prefix, and is empty when nothing was restored. All three are empty for `cache: none`, which is the default and keeps the earlier behaviour, in which the workflow owns any caching. Any other value fails the step with an explicit error.

The save step runs with `if: always()`, so a failed build still persists the package downloads and asset fetches it completed, and it is skipped after an exact hit because a GitHub cache entry is immutable under its key. Untrusted pull requests read the base branch cache and write only to their own scope, which is the same trust boundary as any other `actions/cache` use; treat cache contents as build input, as [cache distribution and retention](CACHE_RETENTION.md) describes.

The restore and save steps use `actions/cache` v6, which runs on Node.js 24 and needs Actions Runner 2.327.1 or later. The runner loads those nested manifests before it evaluates their conditions, so this applies to every use of the build Action, including the default `cache: none`. GitHub-hosted runners meet it; update self-hosted runners before adopting a build Action revision that includes this pin.

Registry closure plan transport requires CLI v0.5.0 or later; published v0.4.0 carries plans only in the local cache. `cache: github` and the registry cache compose. A registry cache (`cache-repo`, `cache-from`, `cache-to`) carries built layers and closure plan records between runners, repositories and developer machines, and survives GitHub's cache eviction; `cache: github` carries the parts that never reach a registry — base inspection records, the Bun package download cache and the image/URL asset caches — but only for the same repository and only until GitHub evicts the entry. With both configured, a fresh runner restores the local caches from GitHub, then pulls any layer it still misses from the registry cache, and reuses matching inputs while rebuilding changed application content:

```yaml
- uses: sakajunquality/bunko/build@<commit>
  with:
    path: .
    repo: ghcr.io/${{ github.repository_owner }}/applications
    push: 'true'
    cache: github
    cache-repo: ghcr.io/${{ github.repository_owner }}/build-cache
```

[`examples/ci/github-actions.yml`](../examples/ci/github-actions.yml) is that workflow in full.

Two limits are worth knowing before relying on the default key. `hashFiles` only sees files under `GITHUB_WORKSPACE`, so an application checked out elsewhere, or a `path` pointing outside the workspace, matches nothing and hashes to the literal `nofiles`: the key then never changes when dependencies change, and the entry is never refreshed. Set `cache-key` yourself in that layout. Second, the save runs on failure by design, so a first run that fails partway stores a partial cache under a key that is immutable: later runs restore that partial content as an exact hit and, because an exact hit skips the save, it stays partial until the hash changes. A build still validates every cached record before reuse, so this costs work, not correctness; change `cache-key` (a run counter or a manual bump) to force a fresh entry.

## Diagnostic output

`check-config` and `doctor` keep their single-line JSON whenever stdout is not a terminal. The choice depends on stdout alone: a pipe or a redirect produces JSON regardless of stderr or environment variables, so steps such as `bunko check-config . | jq -r .status` are unaffected, while a runner that allocates a pseudo-terminal for the step receives the text summary instead. Pass `--format json` wherever the output is parsed, and `--format text` for a readable summary in a local terminal or a job log.

## Invocation constants

`--define KEY=VALUE` is repeatable on build, resolve, apply, check-config and doctor. CLI values override the matching `bunko.build.define` entries for this invocation; other configured entries remain in effect. In a workspace, invocation defines apply to every selected target. Each key must be an identifier or dotted key and each value must be explicit. Duplicate CLI keys and shorthand environment lookups are rejected.

```sh
bunko build . --define 'BUILD_VERSION="1.2.3"' \
  --define 'process.env.FEATURE_ENABLED=true' --repo registry.example/team
```

Values use Bun's define expression syntax; quote strings as JavaScript literals and quote the whole argument for your shell. Effective values enter application cache keys and change the embedded application. Reports and telemetry do not include a define-value field; offline diagnostics list only keys. Defines are not a secret channel: their values are intentionally embedded in artifacts and build diagnostics may describe invalid expressions. Keep runtime secrets in runtime configuration instead.


The CLI container publication workflow builds the amd64/arm64 index once and pushes it by digest without a version tag. It pulls that candidate for both platform smoke tests, verifies the generated applications, and verifies the index provenance before promoting the exact index bytes to the release tag. BuildKit SBOM/provenance descriptors remain in the index. A failed candidate can leave untagged registry content until an operator or registry retention policy removes it; automatic garbage collection is not assumed. A failed candidate does not publish a release tag.

All container publication runs share one concurrency group, including version inputs with and without the `v` prefix. Promotion refuses existing version tags and checks the published digest. The existence check is not a registry compare-and-swap operation: restrict other writers to the release repository. Release tags and existing releases must not be overwritten.

The Dockerfile pins its Bun base and installs Debian packages from the signed snapshot in `container/debian.sources`. Advance both pins together for security updates. Only the snapshot's expiry check is disabled; Debian signature/package verification and HTTPS remain enabled. Fixed package inputs avoid drifting dependencies but do not by themselves promise bit-for-bit Dockerfile rebuilds. The revision label identifies the container recipe checkout; CLI release provenance independently identifies the downloaded CLI payload source.


The build Action accepts newline-separated `cache-from` and `cache-to` locations, including `type=registry,repo=...` and `type=local,src=...` / `type=local,dest=...`. Set `cache-export-error: fail` when cache export failure must fail the job. See [cache distribution](CACHE_RETENTION.md) for ordering, trust, offline and retention behavior.

### OIDC signing

Grant `permissions: id-token: write` and configure registry authentication, then use `sign: keyless` on the build or rebase Action. Install stable cosign 3.x first. See [keyless signing](KEYLESS_SIGNING.md) for exact-identity bunko/cosign verification commands and staging validation.

For scheduled base assessment and gated publication, see [Rebase operations](REBASE_OPERATIONS.md) and the [rebase Action](../rebase/action.yml).

Build/rebase Actions require bunko >=0.10.0 and <1 and inspect the installed version before building. The build Action also requires Actions Runner 2.327.1 or later from the revision that pins `actions/cache` v6 onward; see [the GitHub Actions cache](#the-github-actions-cache). Pin `setup-bunko`'s `version` input explicitly; its independently versioned default is not a compatibility guarantee. An optional rebase `smoke-load-timeout` or build `deps-source` or `git-metadata-from` additionally requires a CLI advertising that flag. Leaving either empty keeps the installed CLI's default and works with 0.10.0. Report schemas are checked before consuming outputs.
