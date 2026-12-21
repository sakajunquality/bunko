#!/usr/bin/env python3
"""Verify already-published bunko bytes and isolated npm/Bun consumers; never publish."""
import argparse
import base64
import hashlib
import json
import os
from pathlib import Path
import re
import subprocess
import tarfile
import tempfile


def version(value):
    if not re.fullmatch(r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|[0-9A-Za-z-]*[A-Za-z-][0-9A-Za-z-]*))*)?", value):
        raise argparse.ArgumentTypeError("Use a version without the v prefix")
    return value


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--version", required=True, type=version)
    parser.add_argument("--previous", required=True, type=version)
    parser.add_argument("--cli-sha256", required=True)
    parser.add_argument("--integrity", required=True, help="SHA512 integrity from successful publishing candidate")
    parser.add_argument("--previous-integrity", required=True, help="SHA512 integrity from the previously verified release")
    parser.add_argument("--dist-tag", choices=["latest", "next"], required=True)
    args = parser.parse_args()
    if not re.fullmatch(r"[0-9a-f]{64}", args.cli_sha256):
        parser.error("Invalid CLI SHA256")
    for value in [args.integrity, args.previous_integrity]:
        try:
            algorithm, encoded = value.split("-", 1)
            if algorithm != "sha512" or len(base64.b64decode(encoded, validate=True)) != 64:
                raise ValueError()
        except (ValueError, TypeError):
            parser.error("Invalid npm SHA512 integrity")
    if args.version == args.previous:
        parser.error("Previous and new versions must differ")
    if "-" in args.version and args.dist_tag == "latest":
        parser.error("This helper does not accept prereleases on latest")

    root = Path(tempfile.mkdtemp(prefix="bunko-release-npm-"))
    env = dict(os.environ)
    for key in list(env):
        if key.lower().startswith(("npm_config_", "bun_config_")):
            env.pop(key)
    for name in ["npmrc-user", "npmrc-global"]:
        (root / name).write_text("")
    for name in ["home", "tmp", "xdg"]:
        (root / name).mkdir()
    # Isolate child processes only; the operator's environment is unchanged.
    env.update(HOME=str(root / "home"), TMPDIR=str(root / "tmp"),
               XDG_CONFIG_HOME=str(root / "xdg"), NPM_CONFIG_USERCONFIG=str(root / "npmrc-user"),
               NPM_CONFIG_GLOBALCONFIG=str(root / "npmrc-global"),
               NPM_CONFIG_CACHE=str(root / "npm-cache"),
               NPM_CONFIG_REGISTRY="https://registry.npmjs.org/",
               BUN_INSTALL_CACHE_DIR=str(root / "bun-cache"))

    def run(command, cwd=root):
        def diagnostics(stdout, stderr):
            def decode(value):
                return value.decode(errors="replace") if isinstance(value, bytes) else (value or "")
            log = root / "command-error.log"
            log.write_text("stdout:\n" + decode(stdout) + "\nstderr:\n" + decode(stderr))
            log.chmod(0o600)
            return log

        try:
            result = subprocess.run(command, cwd=cwd, env=env, text=True,
                                    capture_output=True, timeout=300)
        except subprocess.TimeoutExpired as error:
            log = diagnostics(error.stdout, error.stderr)
            raise RuntimeError(f"{command[0]} timed out; private diagnostics: {log}") from None
        if result.returncode:
            log = diagnostics(result.stdout, result.stderr)
            raise RuntimeError(f"{command[0]} failed (exit {result.returncode}); private diagnostics: {log}")
        return result.stdout.strip()

    package = "@sakajunquality/bunko"
    expected = {"package/" + name for name in ["LICENSE", "PROVENANCE.jsonl", "README.md",
                "SHA256SUMS", "THIRD_PARTY_NOTICES.md", "bunko.js", "package.json"]}

    def verified_package(selected, expected_integrity):
        packed = json.loads(run(["npm", "pack", f"{package}@{selected}", "--ignore-scripts", "--json"]))
        if len(packed) != 1 or packed[0]["filename"] != f"sakajunquality-bunko-{selected}.tgz":
            raise RuntimeError("Unexpected npm pack result")
        archive = root / packed[0]["filename"]
        integrity = "sha512-" + base64.b64encode(hashlib.sha512(archive.read_bytes()).digest()).decode()
        if integrity != expected_integrity:
            raise RuntimeError("Registry tarball differs from the verified release candidate")
        with tarfile.open(archive) as tar:
            members = tar.getmembers()
            # Packages since the isolated launcher add bunko.sh; earlier releases map the executable to bunko.js.
            names = {m.name for m in members}
            launcher = "package/bunko.sh" in names
            if len(members) != len(names) or names - {"package/bunko.sh"} != expected or not all(m.isfile() for m in members):
                raise RuntimeError("Unexpected npm package members; inspect current packaging before adapting the helper")
            cli_hash = hashlib.sha256(tar.extractfile("package/bunko.js").read()).hexdigest()
            launcher_hash = hashlib.sha256(tar.extractfile("package/bunko.sh").read()).hexdigest() if launcher else None
            metadata = json.load(tar.extractfile("package/package.json"))
        if metadata.get("version") != selected or metadata.get("name") != package:
            raise RuntimeError("Published package identity mismatch")
        if metadata.get("scripts") or metadata.get("dependencies") or metadata.get("bin") != {"bunko": "bunko.sh" if launcher else "bunko.js"}:
            raise RuntimeError("Unexpected executable mapping, scripts or runtime dependencies")
        return cli_hash, launcher_hash, sorted(names)

    hashes = {args.version: verified_package(args.version, args.integrity),
              args.previous: verified_package(args.previous, args.previous_integrity)}
    if hashes[args.version][0] != args.cli_sha256:
        raise RuntimeError("Published CLI hash mismatch")

    def check_installed(directory, selected):
        installed = directory / "node_modules/@sakajunquality/bunko/bunko.js"
        executable = directory / "node_modules/.bin/bunko"
        cli_hash, launcher_hash, _ = hashes[selected]
        # The executable is what the verified package maps it to, and every installed byte it runs matches that tarball.
        target = installed.with_name("bunko.sh") if launcher_hash else installed
        if executable.resolve() != target.resolve() or hashlib.sha256(installed.read_bytes()).hexdigest() != cli_hash:
            raise RuntimeError("Installed executable differs from verified release bytes")
        if launcher_hash and hashlib.sha256(target.read_bytes()).hexdigest() != launcher_hash:
            raise RuntimeError("Installed launcher differs from verified release bytes")
        return str(executable)

    consumer = root / "npm"
    consumer.mkdir()
    (consumer / "package.json").write_text(json.dumps({"name": "bunko-release-consumer", "version": "1.0.0", "private": True}))
    sequence = [args.previous, args.version, args.previous, args.version]
    for selected in sequence:
        run(["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund", f"{package}@{selected}"], consumer)
        if run([check_installed(consumer, selected), "version"], consumer) != selected:
            raise RuntimeError("Upgrade/rollback version mismatch")
    audit = run(["npm", "audit", "signatures"], consumer)
    if "1 package has a verified registry signature" not in audit or "1 package has a verified attestation" not in audit:
        raise RuntimeError("Registry signature and npm attestation were not both verified")
    bun_consumer = root / "bun"
    bun_consumer.mkdir()
    (bun_consumer / "package.json").write_text('{"private":true}')
    run(["bun", "add", "--ignore-scripts", f"{package}@{args.version}"], bun_consumer)
    if run([check_installed(bun_consumer, args.version), "version"], bun_consumer) != args.version:
        raise RuntimeError("Bun install version mismatch")
    selectors = {}
    for label, selector in [("exact", args.version), ("tag", args.dist_tag)]:
        resolved = json.loads(run(["npm", "view", f"{package}@{selector}", "version", "--json"]))
        if resolved != args.version:
            raise RuntimeError("Registry selector does not point to the verified release")
        directory = root / ("bunx-" + label)
        directory.mkdir()
        (directory / "package.json").write_text('{"private":true}')
        run(["bun", "add", "--ignore-scripts", f"{package}@{resolved}"], directory)
        check_installed(directory, resolved)
        # Resolve tags read-only, verify installed bytes, then forbid bunx from fetching code.
        if run(["bun", "x", "--no-install", "--package", package, "bunko", "version"], directory) != resolved:
            raise RuntimeError("bunx version mismatch")
        selectors[selector] = resolved
    report = dict(status="passed", version=args.version, integrity=args.integrity,
                  previousIntegrity=args.previous_integrity, cliSha256=hashes[args.version][0],
                  members=hashes[args.version][2], upgradeRollback=sequence, audit=audit,
                  selectors=selectors, bunx="verified local package; --no-install", bunInstall=args.version)
    destination = root / "verification.json"
    destination.write_text(json.dumps(report, indent=2) + "\n")
    print(json.dumps({"status": "passed", "report": str(destination)}))


if __name__ == "__main__":
    main()
