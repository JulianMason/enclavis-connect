import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, relative, resolve, sep } from "node:path";
import { verifyAdmittedExecutableIntegrationIdentity, type PrebuiltExecutableIntegrationIdentityV1 } from "@enclavis/connect-sdk/admission";
import type { PackageConnectionRecipeContributionV1, PackageExecutableIntegrationContributionV1, PackageManifestV1, PackageSourceInputV1, ToolProtocolV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

const maximumDescriptorBytes = 256 * 1024;
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const protocols = new Set<ToolProtocolV1>(["mcp", "openapi", "graphql", "discovery", "website", "custom"]);
interface ExternalRecipeRecord { readonly contributionId?: string; readonly label?: string; readonly protocol?: string; readonly source?: string }
interface ExternalExecutableRecord { readonly contributionId?: string; readonly admittedBundleDirectory?: string }
interface ExternalDescriptorRecord { readonly schema?: string; readonly packageId?: string; readonly skillPath?: string; readonly connectionRecipes?: readonly ExternalRecipeRecord[]; readonly executableIntegrations?: readonly ExternalExecutableRecord[] }
const isText = (value: string | undefined): value is string => value !== undefined && Object.prototype.toString.call(value) === "[object String]" && value.length > 0;
const safeSource = (value: string): boolean => { try { const url = new URL(value); if (url.username.length !== 0 || url.password.length !== 0) return false; if (url.protocol === "https:") return true; return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname); } catch { return false; } };
const ownKeys = (value: ExternalDescriptorRecord | ExternalRecipeRecord | ExternalExecutableRecord, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));
const safeRelativeDirectory = (value: string | undefined): value is string => {
  if (!isText(value) || !value.startsWith("./")) return false;
  const parts = value.split("/");
  return parts[0] === "." && parts.slice(1).every((part, index, rest) => part.length > 0 || index === rest.length - 1) && parts.slice(1).every((part) => part !== "." && part !== "..");
};
const inside = (root: string, candidate: string): boolean => { const remainder = relative(root, candidate); return remainder === "" || (!remainder.startsWith(`..${sep}`) && remainder !== ".."); };

export type ExternalDescriptorPackageSourceInputV1 = Extract<PackageSourceInputV1, { kind: "external_descriptor" }>;
export interface AdmittedExternalPackageV1 {
  readonly manifest: PackageManifestV1;
  readonly executableRoots: ReadonlyMap<string, string>;
  readonly executableIdentities: ReadonlyMap<string, PrebuiltExecutableIntegrationIdentityV1>;
}
interface ParsedDescriptorV1 { readonly descriptorHash: string; readonly descriptorRoot: string; readonly packageId: string; readonly skillManifest?: PackageManifestV1; readonly recipes: readonly PackageConnectionRecipeContributionV1[]; readonly executableRecords: readonly { readonly contributionId: string; readonly admittedBundleDirectory: string }[] }

const parseDescriptor = (source: ExternalDescriptorPackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): ParsedDescriptorV1 => {
  if (!isAbsolute(source.descriptorPath)) throw new Error("external descriptor path must be absolute");
  const descriptorStat = lstatSync(source.descriptorPath);
  if (!descriptorStat.isFile() || descriptorStat.isSymbolicLink() || descriptorStat.size > maximumDescriptorBytes) throw new Error("external descriptor must be a bounded regular file");
  const descriptorBytes = readFileSync(source.descriptorPath);
  const descriptorHash = sha256(descriptorBytes);
  let parsed: ExternalDescriptorRecord | null;
  try {
    const candidate: unknown = JSON.parse(descriptorBytes.toString("utf8"));
    // SAFETY: the object/null and array checks immediately below establish the
    // JSON record boundary before this narrow descriptor view is consumed.
    parsed = candidate as ExternalDescriptorRecord | null;
  } catch { throw new Error("external descriptor is not valid JSON"); }
  if (parsed === null || Array.isArray(parsed) || Object(parsed) !== parsed) throw new Error("external descriptor must be an object");
  const packageId = parsed.packageId; const skillPath = parsed.skillPath;
  if (parsed.schema !== "ExternalPackageDescriptorV1" || !ownKeys(parsed, ["schema", "packageId", "skillPath", "connectionRecipes", "executableIntegrations"]) || !isText(packageId)) throw new Error("external descriptor shape is invalid");
  if (metadata.packageId !== undefined && packageId !== metadata.packageId) throw new Error("external descriptor package ID changed");
  const descriptorRoot = dirname(source.descriptorPath);
  let skillManifest: PackageManifestV1 | undefined;
  if (skillPath !== undefined) {
    if (!isText(skillPath) || !skillPath.endsWith("/")) throw new Error("external descriptor skill path is invalid");
    const skillRoot = resolve(descriptorRoot, skillPath);
    const relativeSkill = relative(descriptorRoot, skillRoot).split(sep).join("/");
    if (!inside(descriptorRoot, skillRoot) || relativeSkill.length === 0 || relativeSkill.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("external descriptor skill path escapes its root");
    skillManifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: `file://${skillRoot}`, packageId, label: metadata.label, license: metadata.license });
  }
  const rawRecipes = parsed.connectionRecipes;
  if (rawRecipes !== undefined && (!Array.isArray(rawRecipes) || rawRecipes.length > 64)) throw new Error("external descriptor recipes are invalid");
  const recipes: PackageConnectionRecipeContributionV1[] = (rawRecipes ?? []).map((entry, index) => {
    if (entry === null || Array.isArray(entry) || Object(entry) !== entry) throw new Error(`external descriptor recipe ${index} is invalid`);
    const contributionId = entry.contributionId; const label = entry.label; const protocol = entry.protocol; const sourceUrl = entry.source;
    // SAFETY: the allow-list check establishes the closed ToolProtocolV1
    // literal before the cast and returned contribution.
    if (!ownKeys(entry, ["contributionId", "label", "protocol", "source"]) || !isText(contributionId) || !isText(label) || !isText(protocol) || !protocols.has(protocol as ToolProtocolV1) || !isText(sourceUrl) || !safeSource(sourceUrl)) throw new Error(`external descriptor recipe ${index} is invalid`);
    // SAFETY: the identical closed-set check immediately above proves this cast.
    return { kind: "connection_recipe", contributionId, label, protocol: protocol as ToolProtocolV1, source: sourceUrl };
  });
  const rawExecutables = parsed.executableIntegrations;
  if (rawExecutables !== undefined && (!Array.isArray(rawExecutables) || rawExecutables.length > 1)) throw new Error("external descriptor supports one executable integration");
  const executableRecords = (rawExecutables ?? []).map((entry, index) => {
    if (entry === null || Array.isArray(entry) || Object(entry) !== entry || !ownKeys(entry, ["contributionId", "admittedBundleDirectory"]) || !isText(entry.contributionId) || !safeRelativeDirectory(entry.admittedBundleDirectory)) throw new Error(`external descriptor executable ${index} is invalid`);
    const admittedBundleDirectory = resolve(descriptorRoot, entry.admittedBundleDirectory.slice(2));
    if (!inside(descriptorRoot, admittedBundleDirectory)) throw new Error(`external descriptor executable ${index} escapes its root`);
    return { contributionId: entry.contributionId, admittedBundleDirectory };
  });
  if (skillManifest === undefined && recipes.length === 0 && executableRecords.length === 0) throw new Error("external descriptor has no contributions");
  return { descriptorHash, descriptorRoot, packageId, skillManifest, recipes, executableRecords };
};

const baseManifest = (parsed: ParsedDescriptorV1, source: ExternalDescriptorPackageSourceInputV1, metadata: { readonly label: string; readonly license: string }): PackageManifestV1 => {
  const contributions = [...(parsed.skillManifest?.contributions ?? []), ...parsed.recipes];
  const rootPath = parsed.skillManifest?.source.kind === "local_directory" ? parsed.skillManifest.source.rootPath : parsed.descriptorRoot;
  const unsigned = { schema: "PackageManifestV1" as const, packageId: parsed.packageId, revision: 1, label: metadata.label, source: { kind: "external_descriptor" as const, descriptorPath: source.descriptorPath, rootPath, locator: `file://${source.descriptorPath}` }, license: metadata.license, rootSha256: "", sourceDigest: parsed.descriptorHash, contributions };
  return Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") });
};

/** Synchronous compatibility normalizer for non-executable external descriptors. */
export const normalizeExternalPackageDescriptor = (source: ExternalDescriptorPackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): PackageManifestV1 => {
  const parsed = parseDescriptor(source, metadata);
  if (parsed.executableRecords.length > 0) throw new Error("executable descriptors require SDK admission");
  return baseManifest(parsed, source, metadata);
};

/** Admit one descriptor against the SDK verifier, then freeze all authority in its contribution. */
export const admitExternalPackageDescriptor = async (source: ExternalDescriptorPackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): Promise<AdmittedExternalPackageV1> => {
  const parsed = parseDescriptor(source, metadata);
  const identities = new Map<string, PrebuiltExecutableIntegrationIdentityV1>();
  const roots = new Map<string, string>();
  const executableContributions: PackageExecutableIntegrationContributionV1[] = [];
  for (const record of parsed.executableRecords) {
    if (identities.has(record.contributionId)) throw new Error("external descriptor contribution IDs must be unique");
    const directoryStat = lstatSync(record.admittedBundleDirectory);
    if (!directoryStat.isDirectory() || directoryStat.isSymbolicLink()) throw new Error("admitted executable bundle directory must be a regular directory");
    const identity = await verifyAdmittedExecutableIntegrationIdentity({ admitted_bundle_directory: record.admittedBundleDirectory });
    const admittedFiles = manifestFiles(identity, record.admittedBundleDirectory);
    executableContributions.push({ kind: "executable_integration", contributionId: record.contributionId, integrationId: identity.manifest.integration_id, manifestDigest: identity.manifestDigest, admittedTreeDigest: identity.admittedTreeDigest, bundleDigest: identity.bundleDigest, dependencyLockDigest: identity.dependencyLockDigest, sbomDigest: identity.sbomDigest, contractDigest: identity.contractDigest, compatibilityDigest: identity.compatibilityDigest, admittedFiles, entryPoint: identity.manifest.entry_point, runtime: identity.manifest.runtime, allowedHosts: identity.manifest.allowed_hosts, filesystem: { readPaths: identity.manifest.filesystem.read_paths, writePaths: identity.manifest.filesystem.write_paths }, storage: { readPaths: identity.manifest.storage.read_paths, writePaths: identity.manifest.storage.write_paths }, credentialFields: identity.manifest.credential_fields, rawSecretFields: identity.manifest.raw_secret_fields, oauthCallback: identity.manifest.oauth_callback === undefined ? undefined : { path: identity.manifest.oauth_callback.path, scopes: identity.manifest.oauth_callback.scopes }, operations: identity.manifest.operations });
    identities.set(record.contributionId, identity); roots.set(record.contributionId, record.admittedBundleDirectory);
  }
  const base = baseManifest(parsed, source, metadata);
  const contributions = [...base.contributions, ...executableContributions];
  const unsigned = { ...base, contributions, rootSha256: "" };
  const manifest = Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") });
  return { manifest, executableRoots: roots, executableIdentities: identities };
};

const manifestFiles = (identity: PrebuiltExecutableIntegrationIdentityV1, root: string): readonly { readonly path: string; readonly sha256: string; readonly size: number; readonly executable: boolean }[] => identity.manifest.admitted_files.map((file) => {
  const path = resolve(root, file.path); const stat = lstatSync(path);
  if (!stat.isFile() || stat.isSymbolicLink()) throw new Error("admitted executable tree contains a non-regular file");
  return { path: file.path, sha256: file.sha256, size: stat.size, executable: (stat.mode & 0o111) !== 0 };
});
