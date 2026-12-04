import { type CredentialProvider } from "../oci/credentials.ts";
import { evidenceComment, packageSourceInfo, type BuildEvidence } from "./sbom-evidence.ts";
import { publicAssetMapping } from "./asset-contexts.ts";
import { declaredLicense, packageLicense } from "./inventory.ts";
import { vendoredLimits } from "./vendored.ts";
import { assertCosign, cosignCommand } from "./cosign.ts";
export { signingEnvironment } from "./cosign.ts";
import { canonicalJSON, sha256 } from "../oci/digest.ts";
import type { BuildResult, PlatformResult } from "./build.ts";
import type { InventoryEntry } from "./deps.ts";
import { parseReference } from "../oci/source.ts";
import { VERSION } from "./config.ts";

export const sbomType = "application/spdx+json";
export const provenanceType = "application/vnd.in-toto+json";

export function spdx(name: string, image: PlatformResult, timestamp: number, runtime?: { version: string; revision: string; embedded: boolean }, evidence?: BuildEvidence) {
  if (image.nodeRuntime) runtime = undefined;
  const release = image.runtime ?? image.compileRuntime;
  const inventory = new Map<string, InventoryEntry>();
  for (const item of [...image.inventory, ...image.bundledInventory ?? []]) inventory.set(`${item.name}@${item.version}`, item);
  const evidencePackages = new Map(evidence?.packages.map((item) => [`${item.name}@${item.version}`, item]));
  // Vendored instances collapse by name@version like any other, but every vendored package keeps its origin,
  // instance count and every license its instances declare.
  const vendored = new Map<string, InventoryEntry[]>();
  for (const item of image.inventory) if (item.origin === "vendored") {
    const key = `${item.name}@${item.version}`;
    let group = vendored.get(key);
    if (!group) vendored.set(key, group = []);
    group.push(item);
  }
  const packages = [...inventory.values()].sort((a, b) => `${a.name}@${a.version}`.localeCompare(`${b.name}@${b.version}`)).map((item) => ({
    SPDXID: `SPDXRef-Package-${sha256(Buffer.from(`${item.name}@${item.version}`)).slice(7)}`,
    ...(evidence || vendored.has(`${item.name}@${item.version}`) ? { sourceInfo: [
      ...vendored.has(`${item.name}@${item.version}`) ? [vendoredSourceInfo(vendored.get(`${item.name}@${item.version}`)!)] : [],
      ...evidence ? [packageSourceInfo(evidencePackages.get(`${item.name}@${item.version}`))] : []].join("; ") } : {}),
    name: item.name, versionInfo: item.version, downloadLocation: "NOASSERTION", filesAnalyzed: false,
    licenseConcluded: "NOASSERTION", licenseDeclared: (vendored.has(`${item.name}@${item.version}`) ? vendoredLicense(vendored.get(`${item.name}@${item.version}`)!) : packageLicense(item.license)) ?? "NOASSERTION", copyrightText: "NOASSERTION",
    externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl",
      referenceLocator: `pkg:npm/${item.name.split("/").map(encodeURIComponent).join("/")}@${encodeURIComponent(item.version)}` }],
  }));
  const root = { SPDXID: "SPDXRef-Image", name, versionInfo: image.manifest.digest, downloadLocation: "NOASSERTION",
    filesAnalyzed: false, licenseConcluded: "NOASSERTION", licenseDeclared: "NOASSERTION", copyrightText: "NOASSERTION" };
  const document = { spdxVersion: "SPDX-2.3", dataLicense: "CC0-1.0", SPDXID: "SPDXRef-DOCUMENT", name: `${name}-${image.platform.architecture}`,
    creationInfo: { creators: [`Tool: bunko-${VERSION}`], created: new Date(timestamp * 1000).toISOString().replace(".000Z", "Z") },
    ...(evidence ? { annotations: [{ annotationType: "OTHER", annotator: `Tool: bunko-${VERSION}`, annotationDate: new Date(timestamp * 1000).toISOString().replace(".000Z", "Z"), comment: evidenceComment(evidence) }] } : {}),
    comment: (image.vendored || image.inventory.some((item) => item.origin === "vendored") ? vendoredDocumentComment : "") + "Application package inventory from bundled inputs and runtime dependencies. Base OS packages are represented only by an explicitly linked external document, when supplied. Undeclared runtime-loaded packages are not inventoried. Unknown license declarations are not inferred.",
    ...(image.baseInventory ? { externalDocumentRefs: [{ externalDocumentId: "DocumentRef-Base", spdxDocument: image.baseInventory.namespace, checksum: { algorithm: "SHA256", checksumValue: image.baseInventory.digest.slice(7) } }] } : {}),
    ...(image.runtime ? { files: [{ SPDXID: "SPDXRef-Bun-Executable", fileName: image.runtime.path, fileTypes: ["BINARY"], checksums: [{ algorithm: "SHA256", checksumValue: image.runtime.executableDigest.slice(7) }], licenseConcluded: "NOASSERTION", licenseInfoInFiles: ["NOASSERTION"], copyrightText: "NOASSERTION" }] } : {}),
    packages: [root, ...packages, ...(image.nodeRuntime ? [{ SPDXID: "SPDXRef-Node-Runtime", name: "node", versionInfo: image.nodeRuntime.version, downloadLocation: "NOASSERTION", filesAnalyzed: false, licenseConcluded: "NOASSERTION", licenseDeclared: "NOASSERTION", copyrightText: "NOASSERTION", comment: "Declared Node major for the base runtime; version and execution are not independently verified", externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: `pkg:generic/node@${image.nodeRuntime.version}` }] }] : []), ...(runtime ? [{ SPDXID: "SPDXRef-Bun-Runtime", name: "bun", versionInfo: runtime.version, downloadLocation: release?.url ?? "NOASSERTION", ...(release ? { checksums: [{ algorithm: "SHA256", checksumValue: release.archiveDigest.slice(7) }] } : {}), filesAnalyzed: false, licenseConcluded: "NOASSERTION", licenseDeclared: "NOASSERTION", copyrightText: "NOASSERTION", comment: release ? `${image.compileRuntime ? "Embedded" : "Injected"} signed release; policy ${release.policy}; signer ${release.signer}; release revision ${release.releaseRevision}; runtime execution not verified` : `${runtime.embedded ? "Embedded" : "Expected base"} Bun runtime revision ${runtime.revision}; custom base runtime identity is not independently verified`, externalRefs: [{ referenceCategory: "PACKAGE-MANAGER", referenceType: "purl", referenceLocator: `pkg:generic/bun@${runtime.version}` }] }] : [])], relationships: [
      { spdxElementId: "SPDXRef-DOCUMENT", relationshipType: "DESCRIBES", relatedSpdxElement: root.SPDXID },
      ...(image.runtime ? [{ spdxElementId: root.SPDXID, relationshipType: "CONTAINS", relatedSpdxElement: "SPDXRef-Bun-Executable" }, { spdxElementId: "SPDXRef-Bun-Executable", relationshipType: "GENERATED_FROM", relatedSpdxElement: "SPDXRef-Bun-Runtime" }] : []),
      ...(image.nodeRuntime ? [{ spdxElementId: root.SPDXID, relationshipType: "DEPENDS_ON", relatedSpdxElement: "SPDXRef-Node-Runtime" }] : []),
      ...(runtime ? [{ spdxElementId: root.SPDXID, relationshipType: runtime.embedded || image.runtime ? "CONTAINS" : "DEPENDS_ON", relatedSpdxElement: "SPDXRef-Bun-Runtime" }] : []),
      ...(image.baseInventory?.described.map((id) => ({ spdxElementId: root.SPDXID, relationshipType: "CONTAINS", relatedSpdxElement: `DocumentRef-Base:${id}` })) ?? []),
      ...packages.map((p) => ({ spdxElementId: root.SPDXID, relationshipType: "CONTAINS", relatedSpdxElement: p.SPDXID })),
    ] };
  return { ...document, documentNamespace: `urn:bunko:spdx:${sha256(canonicalJSON(document))}` };
}

/** Document-level marker of a vendored image; driven by the dependency source, so a tree without versioned packages keeps it. */
export const vendoredDocumentComment = "Runtime dependencies are vendored: host-supplied node_modules bytes whose names, versions and licenses are self-reported by package.json files and not verified against a lockfile. ";

const distinctLicenses = (items: InventoryEntry[]) => [...new Set(items.map((item) => packageLicense(item.license) ?? "unknown"))].sort();

/** The origin statement for `count` instances whose distinct declarations (sorted, `unknown` for none) are `declared`. */
function originStatement(count: number, declared: string[]): string {
  return `origin: vendored; ${count} packaged instance(s); name, version and license are self-reported by package.json and not lock-verified${declared.length > 1 ? `; instances declare different licenses: ${declared.join(", ")}` : ""}`;
}

/** The declared license for distinct declarations: the shared identifier, the conjunction of known identifiers, or none when any instance declares no known identifier. */
function originLicense(declared: string[]): string | undefined {
  if (declared.includes("unknown")) return;
  return declared.length === 1 ? declared[0] : declaredLicense(declared.join(" AND "));
}

/** Per-package origin statement; conflicting instance declarations are listed so none is lost. */
export function vendoredSourceInfo(items: InventoryEntry[]): string { return originStatement(items.length, distinctLicenses(items)); }

function vendoredLicense(items: InventoryEntry[]): string | undefined { return originLicense(distinctLicenses(items)); }

/** The origin statement at the start of a vendored package's sourceInfo; the whole string is compared separately. */
const vendoredSourceInfoPattern = /^(origin: vendored; ([1-9]\d{0,5}) packaged instance\(s\); name, version and license are self-reported by package\.json and not lock-verified(?:; instances declare different licenses: ([^;]*))?)/;

/**
 * The vendored origin statement of an existing SBOM package, accepted only when the writer can emit it:
 * the statement is regenerated from its instance count (bounded by the capture entry limit) and its
 * distinct license list and must match exactly, and the package's declared license must be the one the
 * writer derives. The whole sourceInfo must be that statement followed by exactly `evidence` (the text the
 * writer derives from the package's validated build evidence) or, without evidence, nothing.
 * Text that is not an origin statement returns undefined; a malformed statement is an error.
 */
export function vendoredOrigin(sourceInfo: unknown, licenseDeclared: unknown, id: string, evidence?: string): string | undefined {
  if (typeof sourceInfo !== "string" || !sourceInfo.startsWith("origin: vendored;")) return;
  const match = vendoredSourceInfoPattern.exec(sourceInfo), invalid = () => new Error(`Invalid vendored origin statement in SPDX package ${id}`);
  if (!match) throw invalid();
  const count = Number(match[2]), listed = match[3]?.split(", ") ?? [];
  if (count > vendoredLimits.entries || match[3] !== undefined && listed.length < 2 || listed.length > count || listed.some((license) => license !== "unknown" && packageLicense(license) !== license)) throw invalid();
  const declared = [...new Set(listed)].sort();
  if (originStatement(count, declared) !== match[1] || sourceInfo !== (evidence === undefined ? match[1] : `${match[1]}; ${evidence}`)) throw invalid();
  const license = typeof licenseDeclared === "string" ? licenseDeclared : "NOASSERTION";
  if (listed.length ? license !== (originLicense(declared) ?? "NOASSERTION") : license.includes(" AND ")) throw invalid();
  return match[1];
}

export function provenance(result: BuildResult, lockDigest?: string) {
  const dependency = (uri: string, digest: string) => ({ uri, digest: { sha256: digest.slice(7) } });
  return { _type: "https://in-toto.io/Statement/v1", subject: [{ name: result.imageRepository ?? `bunko.local/${result.target}`, digest: { sha256: result.root.digest.slice(7) } }],
    predicateType: "https://slsa.dev/provenance/v1", predicate: {
      buildDefinition: { buildType: "https://github.com/sakajunquality/bunko/build/v1",
        externalParameters: { ...result.buildParameters, ...(result.signing ? { signing: result.signing } : {}),
          ...(result.depsSource === "vendored" ? { dependencies: { source: "vendored", lockVerified: false, statement: "The source snapshot contains host-supplied dependency bytes (node_modules); no lockfile digest verifies them." } } : {}), platforms: result.images.map((image) => image.platform), mode: result.mode ?? "bundle", ...(result.assetMaterials ? { assetMappings: result.assetMaterials.map(({ digest, ...mapping }) => publicAssetMapping(mapping)) } : {}) },
        internalParameters: { builder: result.builder }, resolvedDependencies: [dependency("urn:bunko:source", result.sourceDigest),
          ...(result.runtimeCA ? [dependency("urn:bunko:runtime-ca", result.runtimeCA.digest)] : []),
          ...(result.assetMaterials ?? []).map((material, index) => ({ ...dependency(`urn:bunko:asset:${"context" in material ? material.context : "image" in material ? "image" : "url"}:${index}`, material.digest), ...(material.platforms ? { annotations: { platforms: material.platforms } } : {}) })),
          ...(lockDigest ? [dependency("urn:bunko:lock", lockDigest)] : []),
          ...result.images.flatMap((image) => { const release = image.runtime ?? image.compileRuntime; return release ? [dependency(release.url, release.archiveDigest), { ...dependency(release.url.replace(/\/[^/]+$/, "/SHASUMS256.txt.asc"), release.checksumDocumentDigest), annotations: { signer: release.signer, policy: release.policy } }] : []; }),
          ...result.images.map((image) => dependency(`urn:bunko:base:${image.platform.architecture}`, image.baseDigest)),
          ...result.images.flatMap((image) => image.baseInventory ? [dependency(image.baseInventory.reference.startsWith("urn:") ? image.baseInventory.reference : `oci://${image.baseInventory.reference}`, image.baseInventory.artifactDigest)] : []),
          ...result.images.flatMap((image) => image.dependencyArtifact ? [dependency(`urn:bunko:dependencies:${image.platform.architecture}`, image.dependencyArtifact)] : []),
          { uri: `https://github.com/oven-sh/bun/tree/${result.toolchain.revision}`, ...(result.toolchain.digest ? { digest: { sha256: result.toolchain.digest.slice(7) } } : {}), annotations: { version: result.toolchain.version } },
        ] },
      runDetails: { builder: { id: `https://github.com/sakajunquality/bunko`, ...(result.builder ? { builderDependencies: [{ uri: `urn:bunko:builder:${result.builder.kind}`, digest: { sha256: result.builder.digest.slice(7) } }] } : {}) }, metadata: {} },
    } };
}

export async function signImages(references: string[], key: string, executable = "cosign", insecure: string[] = [], credentials?: CredentialProvider): Promise<void> {
  const images = [...new Set(references)].map((reference) => {
    const ref = parseReference(reference);
    if (!ref.reference.startsWith("sha256:")) throw new Error("Signing requires an immutable image@digest");
    return { reference, ref };
  });
  if (!images.length) return;
  await assertCosign(executable);
  for (const { reference, ref } of images) {
    // Key-based signatures stay in the selected registry. Never submit to Rekor.
    await cosignCommand(executable, ["sign", "--yes", "--key", key, "--use-signing-config=false", "--tlog-upload=false",
      ...(insecure.includes(ref.registry) ? ["--allow-http-registry"] : []), reference], 120_000, false, credentials);
  }
}

export async function verifyImage(reference: string, key: string, privateSignatures = false, executable = "cosign", insecure: string[] = [], credentials?: CredentialProvider): Promise<void> {
  const ref = parseReference(reference);
  if (!ref.reference.startsWith("sha256:")) throw new Error("Signature verification requires an immutable image@digest");
  await assertCosign(executable);
  await cosignCommand(executable, ["verify", "--key", key, ...(privateSignatures ? ["--insecure-ignore-tlog=true"] : []),
    ...(insecure.includes(ref.registry) ? ["--allow-http-registry"] : []), reference], 120_000, false, credentials);
}
