<p align="center">
  <img src="assets/logo.png" alt="bunko logo" width="200">
</p>

# bunko

Build OCI images from Bun projects without a Dockerfile or Docker daemon. Inspired by Go's [ko](https://ko.build/).

Point bunko at a Bun project and it installs the locked dependencies, bundles the application, composes image layers on top of a Bun base image, and pushes the result straight to a registry. Layers are packed deterministically, so a build can be checked by building it twice (`--verify-deterministic`).

> [!NOTE]
> Bunko is pre-1.0 alpha software. The CLI, configuration and report formats can still change between releases; changes are listed in the [release notes](docs/RELEASE_NOTES.md). Read the [limitations](#limitations-and-trust-boundary) before adopting it.

## Quick start

You need [Bun](https://bun.sh) `>=1.3.13 <1.4 || >=1.4.2 <1.6` on Linux or macOS, and a project whose `package.json` names an entrypoint:

```json
{
  "name": "hello",
  "type": "module",
  "module": "src/server.ts",
  "bunko": { "ports": [3000] }
}
```

Build it into a local OCI layout. No Docker, no registry:

```sh
bunx @sakajunquality/bunko@0.12.13 build . --push=false --oci-layout ./image
```

Publish it to a registry you are already logged in to. This prints one `ghcr.io/OWNER/hello@sha256:...` line:

```sh
bunx @sakajunquality/bunko@0.12.13 build . --repo ghcr.io/OWNER
```

Or load it into a local Docker daemon and run the tag it prints (add `--platform linux/arm64` on Apple Silicon):

```sh
bunx @sakajunquality/bunko@0.12.13 build . --local
```

Projects with dependencies need a text `bun.lock`. From here, the [cookbook](docs/COOKBOOK.md) has configuration snippets by task and the [usage overview](docs/USAGE.md) tours every workflow.

## Install

| Channel | How |
| --- | --- |
| npm | `bunx @sakajunquality/bunko@0.12.13 version`, or `npm install -g @sakajunquality/bunko`. Bun must already be on PATH. See [npm distribution](docs/NPM_DISTRIBUTION.md). |
| GitHub Actions | [`sakajunquality/setup-bunko`](https://github.com/marketplace/actions/setup-bunko) installs a checksum- and provenance-verified CLI; the [build Action](docs/CI.md) runs it and reports digests, timings and cache status. |
| Container | `ghcr.io/sakajunquality/bunko:v0.12.13`, a nonroot image for GitLab CI, Cloud Build and Kubernetes Jobs. See [CLI container](docs/CLI_CONTAINER.md). |
| Release assets | Download `bunko.js` with its checksums and signed provenance from the [v0.12.13 release](https://github.com/sakajunquality/bunko/releases/tag/v0.12.13) and run it with `bun --no-env-file --config=/dev/null ./bunko.js`, so the project's `bunfig.toml` and `.env` files are not applied to the CLI. See [verifying a release](docs/RELEASE_PROVENANCE.md). |

The current published release is **v0.12.13**. The `main` branch can be ahead of it; [compatibility](docs/COMPATIBILITY.md) lists the Bun versions each release accepts.

## What it does

- **Three build modes.** Bundle (the default), [source-preserving](docs/SOURCE_MODE.md), and [compile](docs/COMPILE.md) to a single executable, on glibc or [Alpine/musl](docs/MUSL.md) bases.
- **Layered for reuse.** Layers are ordered `base → deps → assets → app`, so a source-only change does not re-upload dependencies. Local and registry [caches](docs/CACHE_RETENTION.md) carry layers between builds and runners.
- **Workspaces.** Build and publish several services from one Bun workspace, with per-service or shared dependency layers. See the [usage overview](docs/USAGE.md#workspaces-and-monorepos).
- **Multi-platform.** `linux/amd64` and `linux/arm64` from any supported host. Native addons with prebuilt Linux binaries can be kept as runtime packages on a base that provides their shared libraries.
- **Deployment manifests.** `bunko resolve` replaces `bunko://<dir>` references in YAML and JSON with published digests, as `ko resolve` does; `bunko apply` and kind loading cover [local development](docs/LOCAL_DEVELOPMENT.md).
- **Registries.** Docker-compatible credentials by default, with opt-in GitHub, Google, AWS and Podman sources. The [registry matrix](docs/REGISTRIES.md) separates implemented authentication from verified interoperability.
- **Supply chain.** Opt-in [SBOM, provenance and signing](docs/SUPPLY_CHAIN.md), [keyless signing](docs/KEYLESS_SIGNING.md), and [base image rebasing](docs/REBASE.md) without a rebuild.
- **Other runtimes and bases.** [Run the image on Node](docs/NODE_RUNTIME.md) instead of Bun, or [inject a signed Bun runtime](docs/RUNTIME_INJECTION.md) into a distroless or custom base.

Coming from a Dockerfile? See [migrating from a Dockerfile](docs/MIGRATING_FROM_DOCKERFILE.md) and the [comparison with ko and BuildKit](docs/COMPARISON.md).

## Limitations and trust boundary

Bunko builds trusted inputs on the host; it is not a sandbox. Install scripts never run, and build-time macros are rejected. Use isolated runners for untrusted projects, and see the [security policy](SECURITY.md) for the full boundary.

Not supported: Windows hosts, nested workspaces, `file:`/`link:`/git dependencies, bytecode, source symlinks, macros and computed application imports in bundle or compile mode, and runtime packages that need install scripts unless explicitly allowed or supplied as a prepared artifact. Unknown or unsupported settings fail explicitly instead of being ignored. [Application compatibility](docs/APPLICATION_COMPATIBILITY.md) has the details and the available workarounds.

## Documentation

The [documentation index](docs/README.md) lists every guide. Common starting points:

- [Cookbook](docs/COOKBOOK.md): configuration snippets by task
- [Usage overview](docs/USAGE.md): each workflow with runnable examples
- [Configuration](docs/CONFIGURATION.md) and the normative [specification](docs/SPEC.md)
- [Building in CI](docs/CI.md) and [registry authentication](docs/REGISTRY_AUTH.md)
- [Examples](examples)
- [Roadmap](docs/ROADMAP.md)

## Contributing

Bug reports, compatibility reports and pull requests are welcome. See [CONTRIBUTING.md](CONTRIBUTING.md) for the development setup and what a change needs. Report vulnerabilities privately as described in [SECURITY.md](SECURITY.md).

## License

[MIT](LICENSE). Bundled dependencies retain their own licenses; see the [third-party notices](THIRD_PARTY_NOTICES.md).
