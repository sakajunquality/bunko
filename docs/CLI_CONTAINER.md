# CLI container

The current container recipe packages the published, checksum-verified JavaScript CLI with pinned Bun 1.4.5, GnuPG's `gpgv`, Git and CA certificates. The published 0.14.0 reference is `ghcr.io/sakajunquality/bunko:v0.14.0`, with verified multiarchitecture index `sha256:6acc4cf2756f69760d6151b852e9e189af00ee7e174d640a6f725e36cbfcace2`. This recipe supports Bun lockfile v2. Pin the published index digest for reproducible consumption. Container publication and source release publication are separate operations.

The image defaults to UID/GID 65532 and includes no Docker daemon or cloud credential helpers. Build inputs can be mounted read-only. `/tmp`, the output directory and the selected cache directory need writable storage; a Docker socket is unnecessary. A source directory must contain the application manifest and lockfile where required.

```sh
mkdir -p output
docker run --rm --read-only --cap-drop=ALL --security-opt=no-new-privileges \
  --user "$(id -u):$(id -g)" --tmpfs /tmp:rw,nosuid,nodev,size=2g \
  --env HOME=/tmp/bunko-home --env XDG_CACHE_HOME=/tmp/bunko-cache \
  --mount "type=bind,source=$PWD,target=/work,readonly" \
  --mount "type=bind,source=$PWD/output,target=/out" \
  ghcr.io/sakajunquality/bunko@sha256:6acc4cf2756f69760d6151b852e9e189af00ee7e174d640a6f725e36cbfcace2 \
  build /work --push=false --oci-layout /out/image --report /out/report.json
```

For publication, supply `--repo` and `--push=true`, and mount a dedicated Docker credential configuration read-only with `DOCKER_CONFIG` pointing to its directory. Use short-lived provider credentials acquired by the outer CI workflow. A configuration referencing `gcloud`, ECR or another external credential helper requires that helper in the builder environment; this image does not silently download helpers. Avoid mounting an entire personal home directory.

Examples:

- [Kubernetes Job](../examples/ci/kubernetes-job.yaml): prepared source/output PVCs, nonroot identity, read-only root filesystem and explicit temporary/cache volumes. Provision the named PVCs and populate the source before running the Job.
- [GitLab CI](../examples/ci/gitlab.yml): shell-compatible entrypoint override and retained layout/report artifacts. The runner must provide a workspace writable by the configured user.
- [Cloud Build](../examples/ci/cloudbuild.yaml): a preparation step creates an output directory owned by UID 65532; source checkout files must remain readable by that user. It does not automatically reuse a host gcloud helper.

These YAML files are configuration examples, not claims of live execution on every CI provider. The repeated container smoke test runs the builder as nonroot with a read-only root filesystem, without a Docker socket, then executes its compiled application separately on Linux amd64 and arm64.

The release workflow explicitly dispatches container packaging after uploading all assets; it does not rely on a release event created by `GITHUB_TOKEN` triggering another workflow. Manual dispatch is also supported on main. Dispatch runs in a separate job so it can be retried without recreating a release. A successful release workflow confirms dispatch, not container publication; check the linked CLI container workflow before using the image. The container uses the reviewed recipe at the dispatched main commit, even when packaging an older CLI release; its attestation records that recipe commit separately from the verified CLI release.

The publication workflow refuses to replace an existing version tag. It uploads a candidate by digest with BuildKit SBOM/provenance metadata, validates both platform builders and their compiled applications, generates and verifies the GitHub index attestation against the repository/workflow/source identity, then promotes those unchanged bytes to the version tag. Each CLI release must carry its release provenance bundle.

Verify the published index using its recorded digest and the source ref/commit of the container workflow run:

```sh
gh attestation verify "oci://ghcr.io/sakajunquality/bunko@$IMAGE_DIGEST" \
  --repo sakajunquality/bunko \
  --signer-workflow sakajunquality/bunko/.github/workflows/container.yml \
  --source-ref "$SOURCE_REF" --source-digest "$SOURCE_COMMIT" \
  --deny-self-hosted-runners
```

A Dockerfile builds this tool distribution. Bunko application builds still construct OCI layers directly and do not gain arbitrary RUN or package-manager execution.

## Historical rc.3 validation

[Container workflow 34229522090](https://github.com/sakajunquality/bunko/actions/runs/34229522090) completed publication and exact-source attestation verification on 2026-09-08. The recipe source was `refs/heads/main` at `589564556d67568d163f7e61e67da41cb90698de`; the CLI payload was the checksum-pinned rc.3 release. Both platform builders compiled and executed the dependency fixture before publication. The published index `sha256:96089cd845b26fc8a12c5495b007c7ce76be47617ec6621382fc7e9ad356464e` was then pulled for Linux amd64 and arm64 using an empty Docker credential configuration, and both images returned `0.1.0-rc.3` under nonroot, read-only, network-disabled execution.

## Published rc.4 validation

[Container workflow 34286476774](https://github.com/sakajunquality/bunko/actions/runs/34286476774) completed publication and exact-source attestation verification on 2026-09-09. The recipe source was `refs/heads/main` at `d89fecd854135500e994724573dc58226cae0cdf`; the CLI payload was the attested rc.4 release. Both platform builders generated/frozen-installed a Bun v2 lock, compiled and executed its application before publication. The rc.4 index `sha256:54d571385dd58d03f17606aa33f9020847fbb35357ddd8293d90c2c05decd174` was independently pulled for amd64 and arm64 with an empty Docker credential configuration; both ran `version` successfully with nonroot defaults, a read-only root filesystem, no network and dropped capabilities. See [rc.4 validation](validation/rc4.md) for exact CLI identity and fixture scope.

## Published rc.5 validation

[Container workflow 34308988320](https://github.com/sakajunquality/bunko/actions/runs/34308988320) validated, attested and promoted index `sha256:ce1cb4515ae18c52b219f3d39b2e8b32783dce66f680b90c3ec7d1a03fd22e30` from recipe commit `aebb1697329c02170631fb4c538a8b276feb5769`. Independent exact-source attestation verification, anonymous pulls and nonroot, read-only, network-disabled execution passed for both architectures. Both in-image CLI hashes match the published rc.5 JavaScript. See [rc.5 evidence](validation/rc5.md).

## Published 0.1.0 validation

[Container workflow 34318353999](https://github.com/sakajunquality/bunko/actions/runs/34318353999) validated and promoted the 0.1.0 index `sha256:1f31e7756fb93926de29b2fce46b5070e35d268b7c48415d27d10725c5e1a8e9` from recipe source `72d9ac859fd1c499c2d1856a11891101f25f99df`. Both platform builders compiled and ran the application before publication. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and in-image CLI hash comparison passed on amd64 and arm64. See [0.1.0 evidence](validation/v0.1.0.md).

## Published 0.1.1 validation

[Container workflow 34354019145](https://github.com/sakajunquality/bunko/actions/runs/34354019145) validated and promoted the 0.1.1 index `sha256:9adf1365ed09a2067d839819f041cd4dfe52fde6cfee735390edf2876e7afee8` from recipe source `d060057d7831da8dff65bc762abbbffab4ee3879`. Both platform builders compiled and ran the application before publication. Independent exact-source index attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and in-image CLI hash comparison passed on amd64 and arm64. The CLI hash matches the signed GitHub 0.1.1 release. See [0.1.1 evidence](validation/v0.1.1.md).

## Published 0.1.2 validation

[Container workflow 34417350016](https://github.com/sakajunquality/bunko/actions/runs/34417350016) validated and promoted the 0.1.2 index `sha256:374f60f864226e03dc3eb47fcc3bd57954f148a200e6c5f4722ad0e50c4e3393` from recipe source `bed0ac61fba055c84212cd4a09e9dd4f13b5f6dd`. Both platform builders compiled and ran their application before publication. Independent exact-source index attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and in-image CLI hash comparison passed on amd64 and arm64. Both in-image CLI hashes match the signed GitHub 0.1.2 release. See [0.1.2 evidence](validation/v0.1.2.md).

## Published 0.1.3 validation

[Container workflow 34432539667](https://github.com/sakajunquality/bunko/actions/runs/34432539667) validated and promoted the 0.1.3 index `sha256:ea4edd5f47f9dd0c8e584409370784fa5936cb8d487ac8badbdc6863b5635f54` from recipe source `329286645a118d5c7a4f468c98fc3f970dc1c40c`. Both platform builders compiled and ran their application before publication. Independent exact-source index attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and in-image CLI hash comparison passed on amd64 and arm64. Both in-image CLI hashes match the signed GitHub 0.1.3 release. See [0.1.3 evidence](validation/v0.1.3.md).

## Published 0.1.4 validation

[Container workflow 34437338920](https://github.com/sakajunquality/bunko/actions/runs/34437338920) validated and promoted the 0.1.4 index `sha256:0f550c7c5aef48fce3886ba5cc7805d5b0aba85f89b4dcba6b581c45d9e6813d` from recipe source `c521995c68d10c6e5a0d87d9933b0486209f7b70`. Both platform builders compiled and ran their application before publication. Independent exact-source index attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and in-image CLI hash comparison passed on amd64 and arm64. Both in-image CLI hashes match the signed GitHub 0.1.4 release. See [0.1.4 evidence](validation/v0.1.4.md).

## Published 0.2.0 validation

[Container run 34441528824](https://github.com/sakajunquality/bunko/actions/runs/34441528824) published index `sha256:b314b744103db075ccc9b787cce0a740a98c6edf2ce7740762a6972893411f47` from source `e3644475fecfae587db11a8c7dca229dbd6c4ca1`. Independent exact-source attestation, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match the signed GitHub release. See [0.2.0 evidence](validation/v0.2.0.md).


## Published 0.3.0 validation

[Container workflow 34446574166](https://github.com/sakajunquality/bunko/actions/runs/34446574166) validated, attested and promoted index `sha256:5bc819edba84d1236d42bde60a5cc2a2d147c37525318141251bec5a6d210dea` from recipe source `c75a6c815553ac0502addbeb69f7f449f9e04e91`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.3.0 evidence](validation/v0.3.0.md).


## Published 0.3.1 validation

[Container workflow 34453811498](https://github.com/sakajunquality/bunko/actions/runs/34453811498) validated, attested and promoted index `sha256:4e53278d95cacb1e025dee01bc6bfedcb53bb0ab521399398e185263bd477644` from recipe source `9f86e18f06c61272854c752a542d40c6d29600ca`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.3.1 evidence](validation/v0.3.1.md).

## Published 0.3.2 validation

[Container workflow 34466016363](https://github.com/sakajunquality/bunko/actions/runs/34466016363) validated, attested and promoted index `sha256:f3575f26a2c90aee2655658e73e0690350f3dce5b4c16bded0ff032807692df5` from recipe source `f50923f49d8889857b1e5769b15c234b7cfb8095`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.3.2 evidence](validation/v0.3.2.md).

## Published 0.4.0 validation

[Container workflow 34477435941](https://github.com/sakajunquality/bunko/actions/runs/34477435941) validated, attested and promoted index `sha256:4d48a39f82b4df14fe71236a047ef977cb3c733a95d00431e8890ab1687f53c1` from recipe source `0492630c520d4d9608e1fa41494568c00b09a7d9`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.4.0 evidence](validation/v0.4.0.md).

## Published 0.5.0 validation

[Container workflow 34497997417](https://github.com/sakajunquality/bunko/actions/runs/34497997417) validated, attested and promoted index `sha256:822568df340c3491ab69635bdf7d63b8a315a75443c16fed7a62e62e2425581f` from recipe source `45f2daab119ed5d378f315c75afb73b322014086`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.5.0 evidence](validation/v0.5.0.md).

## Published 0.6.0 validation

[Container workflow 34545935367](https://github.com/sakajunquality/bunko/actions/runs/34545935367) validated, attested and promoted index `sha256:3f810a26ea2aedfab38b22a0b659828ff636a3ad66f0feadc17e149fb1367edd` from recipe source `e5b96c59cecef2f4ed3fd69a1d7fabb219df4c28`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.6.0 evidence](validation/v0.6.0.md).


## Published 0.6.1 validation

[Container workflow 34551869035](https://github.com/sakajunquality/bunko/actions/runs/34551869035) validated, attested and promoted index `sha256:9372917d18b3787782d67f6a104f4f2faffecd97bf8b1f320f4e52675d90f761` from recipe source `965bbce218c935e29cfb2d87e00b733dbcbf86b1`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.6.1 evidence](validation/v0.6.1.md).


## Published 0.6.2 validation

[Container workflow 34559147568](https://github.com/sakajunquality/bunko/actions/runs/34559147568) validated, attested and promoted index `sha256:e597562078a86d7982d0e0578c16f36e0a485c4dfc0c1f078abc8c49fda805c2` from recipe source `ab6d35eb7c39369b1c2491c4b94c20e656b4548b`. Independent exact-source attestation verification, anonymous pulls, nonroot/read-only/network-disabled execution and CLI hash comparison passed on Linux amd64 and arm64. See [0.6.2 evidence](validation/v0.6.2.md).


## v0.8.0 publication

[Container workflow 34744597646](https://github.com/sakajunquality/bunko/actions/runs/34744597646) validated, attested and promoted index `sha256:3bb3b7eac4ded3cec5e4392f3f9b4d5ffcdedf72f9fa090402437be0762d638a` from recipe source `9ec19b72a2ef8b65d3933154484a7de5b301a620`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match the GitHub v0.8.0 release. See [release evidence](validation/v0.8.0.md).

## v0.8.1 publication

[Container workflow 34812832551](https://github.com/sakajunquality/bunko/actions/runs/34812832551) validated, attested and promoted index `sha256:96a39d371765f758f67db34ffdaeb97b9138d928c0c856b82ca51161086fefc6` from recipe source `46accad26dffa92ab039031a3301ef24ea9f80ff`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match the GitHub v0.8.1 release. See [release evidence](validation/v0.8.1.md).

## v0.8.2 publication

[Container workflow 34851079124](https://github.com/sakajunquality/bunko/actions/runs/34851079124) validated, attested and promoted index `sha256:5a88d47ee434ae70db4ff8dab40c02ebe8a654931be5b62f67cf8fa2d5dfa401` from recipe source `5a52fb58c1c370cbd276eedcee2bb730942034b4`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match the GitHub v0.8.2 release. See [release evidence](validation/v0.8.2.md).

## v0.8.3 publication

[Container workflow 34921024301](https://github.com/sakajunquality/bunko/actions/runs/34921024301) validated, attested and promoted index `sha256:489db88df785fe25d457ac8c1ff96224400f15911d810dab216a529221b30b5d` from recipe source `ddee9a0d5eb0e2c26ea61ecab32fdd9adbb1f5e8`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match the GitHub v0.8.3 release. See [release evidence](validation/v0.8.3.md).

## v0.9.0 publication

[Container workflow 35077491818](https://github.com/sakajunquality/bunko/actions/runs/35077491818) validated, attested and promoted index `sha256:b29b44b83ecb873b44e672f5c88cb9c1d42c4ef8896bd9121608375473665028` from recipe source `5d140475499615246998df479276e50e5b0f006d`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.9.0. See [release evidence](validation/v0.9.0.md).

## v0.10.0 publication

[Container workflow 35160356011](https://github.com/sakajunquality/bunko/actions/runs/35160356011) validated, attested and promoted index `sha256:300ca12f6d85aeceaa32d76dac76aba2de2809e56b570b24debae2beee68dd6e` from recipe source `8a8a26ad8c1b2a79ab75603dbb5109f10f18f266`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.10.0. See [release evidence](validation/v0.10.0.md).

## v0.11.0 publication

[Container workflow 35177955862](https://github.com/sakajunquality/bunko/actions/runs/35177955862) validated, attested and promoted index `sha256:a90e6a5b8916b91e766dab1acb840d50991c6f2f84cdfab1a1a8728940f07059` from recipe source `9caa1c3b086be9eaea779dec525e5f5e9356920e`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.11.0. See [release evidence](validation/v0.11.0.md).

## v0.12.0 publication

[Container workflow 35193164734](https://github.com/sakajunquality/bunko/actions/runs/35193164734) validated, attested and promoted index `sha256:7471b3afbd13e2ae51bdaf27d61a9d77b88f514f3bee45a7088440f4f25aa437` from recipe source `77b4116069e1853439ca1b2e00a8e7d2a0aa00e0`. Independent exact-source attestation verification, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.12.0. See [release evidence](validation/v0.12.0.md).

## Explicit native registry authentication

These options are available in v0.10.0 and later. Pin the current verified container digest for reproducible use.

A builder with `--auth-source github` can use an explicitly supplied `GITHUB_TOKEN` without a Docker configuration. On GKE/Cloud Build use `--auth-source google` and grant the workload's service account Artifact Registry access; bunko uses the metadata token endpoint. Explicit `GOOGLE_OAUTH_ACCESS_TOKEN` also works. Neither path installs a helper or requires a Docker socket. Other Docker helper configurations still require a derived image containing the helper.

For the Kubernetes Job example, retain the nonroot/read-only security settings and writable temporary/cache volumes. Use the reviewed v0.14.0 digest shown above. For GKE, configure `serviceAccountName` for workload identity and replace the args with:

```yaml
args: [build, /work, --repo, LOCATION-docker.pkg.dev/PROJECT/REPOSITORY/app, --bare, --auth-source, google]
```

For GitHub authentication use `--auth-source github` and a namespace-scoped Secret:

```yaml
env:
  - name: GITHUB_TOKEN
    valueFrom:
      secretKeyRef: {name: bunko-registry-token, key: token}
```

Alternatively mount a dedicated Docker configuration Secret read-only and set `DOCKER_CONFIG` to its directory. Do not include credentials in the source PVC. Keep token inputs out of logs and avoid mounting an entire home directory. YAML examples do not establish live GKE/Cloud Build validation.

For EKS, configure IRSA or EKS Pod Identity on the Job service account and use `--auth-source aws` with the exact private ECR repository. Bunko reads the projected token/container endpoint only when AWS authentication is enabled and the registry matches ECR. `AWS_EC2_METADATA_DISABLED=true` prevents falling back to a node identity if no workload identity is available. Native AWS profiles and SSO remain unsupported; use a helper-equipped derived image for those workflows.

## v0.12.2 publication

[Container workflow 35240746205](https://github.com/sakajunquality/bunko/actions/runs/35240746205) validated, attested and promoted index `sha256:b884a54d5c62bb872ee6598de3522180c920991c800858fd01c2380bf8a1b09f` from recipe source `ce3f6d3c88c32a73f2c7593b2610566c12c51f8a`. Independent exact-source attestation, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.12.2. See [release evidence](validation/v0.12.2.md).

## v0.12.3 publication

[Container workflow 35305646230](https://github.com/sakajunquality/bunko/actions/runs/35305646230) validated, attested and promoted index `sha256:02cee62eed8c117ece5f3f31240c6272935fe3b776986d8c82bbbb31c2ad5765` from recipe source `e2cd9359d6c49d1f6de30a6c8faf339455c36e6a`. Independent exact-source attestation, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.12.3. See [release evidence](validation/v0.12.3.md).

## v0.14.0 publication

[Container workflow 50789619658](https://github.com/sakajunquality/bunko/actions/runs/50789619658), dispatched automatically by the release, validated, attested and promoted index `sha256:6acc4cf2756f69760d6151b852e9e189af00ee7e174d640a6f725e36cbfcace2` from recipe source `24e878eeabb86aeb2dfb41cbdabd86df11b32695`. An independent consumer check verified the index attestation, pulled both platforms by digest and ran them read-only as the default nonroot user; each reported 0.14.0 with the CLI SHA256 of the GitHub release. See the [v0.14.0 validation record](validation/v0.14.0.md).

## v0.13.0 publication

[Container workflow 50732888724](https://github.com/sakajunquality/bunko/actions/runs/50732888724), dispatched automatically by the release, validated, attested and promoted index `sha256:e580b3110d35aa9bb462b1fe97bb52a98e4910886adbdd66f2afea40b0dfafc1` from recipe source `41942bf07fb0bca669a6f9a60adfaa6bf0b9954e`. The index attestation verifies against the container workflow, `refs/heads/main` and that source commit. See [release evidence](validation/v0.13.0.md).

## v0.12.13 publication

[Container workflow 50710267312](https://github.com/sakajunquality/bunko/actions/runs/50710267312), dispatched automatically by the release, validated, attested and promoted index `sha256:9a71d2442d9c73ccb98ac5c9216dedfede7ec31ffb43b08490a8d0f89a284514` from recipe source `bc24ad1b2e67697120245870d486f379c7d001d0`. The index attestation verifies against the container workflow, `refs/heads/main` and that source commit, and is rejected for a different source ref. See [release evidence](validation/v0.12.13.md).

## v0.12.6 publication

[Container workflow 44779500485](https://github.com/sakajunquality/bunko/actions/runs/44779500485) validated, attested and promoted index `sha256:5a25538057320cff2ddde0ae98ce8cf10dc686cc3a2f157b368cc81ef19aff95` from recipe source `d34ed13951d884f8e27287f868966946e4069e23`. Independent exact-source attestation, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.12.6. The automatically dispatched [run 44776990350](https://github.com/sakajunquality/bunko/actions/runs/44776990350) stopped in candidate validation before attestation and promotion; see [release evidence](validation/v0.12.6.md).

## v0.12.5 publication

[Container workflow 35444675635](https://github.com/sakajunquality/bunko/actions/runs/35444675635) validated, attested and promoted index `sha256:471715f3e0c88b845247f06187b5c241f16944c0e15154694844f28c3e1d5562` from recipe source `2ed0b81b03bfcc960631dc83c8fa6c324e68dd9a`. Independent exact-source attestation, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.12.5. See [release evidence](validation/v0.12.5.md).

## v0.12.4 publication

[Container workflow 35313903638](https://github.com/sakajunquality/bunko/actions/runs/35313903638) validated, attested and promoted index `sha256:4819a5bc95248421f13a8d48ee42212fe97bce0951ff9192c6c69346cd0eafa1` from recipe source `f3b5b66758b725b1eb793237f5fa3f75ebc01a41`. Independent exact-source attestation, anonymous pulls and nonroot/read-only/network-disabled execution passed on amd64 and arm64. Both in-image CLI hashes match GitHub v0.12.4. See [release evidence](validation/v0.12.4.md).
