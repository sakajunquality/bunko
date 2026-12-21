import { canonicalJSON, sha256 } from "../oci/digest.ts";
import type { Project } from "./config.ts";

/**
 * Digest of the effective configuration of a target: `package.json.bunko` with every command-line override applied,
 * without the platform. Builds of one image on separate hosts share it, which `merge-layouts` relies on, since the
 * source digest covers files only. Every value hashed here is already readable from the image it configures.
 */
export function configDigest(project: Project): string {
  const { mode, entrypoint, entrypoints, defaultEntrypoint, external, depsStrategy, depsSource, nativeRequired, workdir, bunPath, runtimeInject, runtimeLibc, runtimeCpu, runtimeKind, nodeVersion, runtimeArgs, args, user, env, ports,
    labels, annotations, inheritBaseOciLabels, allowIgnoredScripts, assets, assetMappings, assetExcludes, assetMode, runtimeSystemCaTrust, dataPath, build } = project;
  return sha256(canonicalJSON(JSON.parse(JSON.stringify({ mode, entrypoint, entrypoints, defaultEntrypoint, external, depsStrategy, depsSource, nativeRequired, workdir, bunPath, runtimeInject, runtimeLibc, runtimeCpu, runtimeKind, nodeVersion, runtimeArgs, args, user, env, ports,
    labels, annotations, inheritBaseOciLabels, allowIgnoredScripts, assets, assetMappings, assetExcludes, assetMode, runtimeSystemCaTrust, certificateCount: project.runtimeCAs.length, dataPath, build }))));
}

/** Describe effective build policy without serializing define or runtime argument values. */
export function buildParameters(project: Project) {
  return {
    defineKeys: Object.keys(project.build.define).sort(),
    ...(project.build.alias ? { alias: Object.fromEntries(Object.entries(project.build.alias).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) } : {}),
    ...(project.build.packageFiles ? { packageFiles: Object.fromEntries(Object.entries(project.build.packageFiles).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)) } : {}),
    runtime: { ...(project.runtimeKind === "node" ? { kind: "node", nodeVersion: project.nodeVersion, versionVerified: false } : {}), libc: project.runtimeLibc, ...(project.runtimeCpu === "modern" ? { cpu: "modern" } : {}), argumentCount: project.runtimeArgs.length, argumentsDigest: sha256(canonicalJSON(project.runtimeArgs)),
      path: project.bunPath, injection: project.runtimeInject, certificateCount: project.runtimeCAs.length, systemCaTrust: project.runtimeSystemCaTrust },
    assets: { excludes: [...project.assetExcludes], mode: project.assetMode },
  };
}
