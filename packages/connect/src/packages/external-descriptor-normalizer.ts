import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { PackageConnectionRecipeContributionV1, PackageManifestV1, PackageSourceInputV1, ToolProtocolV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

const maximumDescriptorBytes = 256 * 1024;
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const protocols = new Set<ToolProtocolV1>(["mcp", "openapi", "graphql", "discovery", "website", "custom"]);
interface ExternalRecipeRecord { readonly contributionId?: string; readonly label?: string; readonly protocol?: string; readonly source?: string }
interface ExternalDescriptorRecord { readonly schema?: string; readonly packageId?: string; readonly skillPath?: string; readonly connectionRecipes?: readonly ExternalRecipeRecord[] }
const isText = (value: string | undefined): value is string => value !== undefined && Object.prototype.toString.call(value) === "[object String]" && value.length > 0;
const safeSource = (value: string): boolean => { try { const url = new URL(value); if (url.username.length !== 0 || url.password.length !== 0) return false; if (url.protocol === "https:") return true; return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname); } catch { return false; } };
const ownKeys = (value: ExternalDescriptorRecord | ExternalRecipeRecord, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));

export type ExternalDescriptorPackageSourceInputV1 = Extract<PackageSourceInputV1, { kind: "external_descriptor" }>;

/** Reads a bounded descriptor at the I/O boundary and folds it into the canonical Package manifest. */
export const normalizeExternalPackageDescriptor = (source: ExternalDescriptorPackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): PackageManifestV1 => {
  if (!isAbsolute(source.descriptorPath)) throw new Error("external descriptor path must be absolute");
  const descriptorStat = lstatSync(source.descriptorPath);
  if (!descriptorStat.isFile() || descriptorStat.isSymbolicLink() || descriptorStat.size > maximumDescriptorBytes) throw new Error("external descriptor must be a bounded regular file");
  const descriptorBytes = readFileSync(source.descriptorPath);
  const descriptorHash = sha256(descriptorBytes);
  // SAFETY: the JSON object-tag check rejects primitives and arrays before this boundary cast.
  const parsed = JSON.parse(descriptorBytes.toString("utf8")) as ExternalDescriptorRecord | null;
  if (parsed === null || Array.isArray(parsed) || Object(parsed) !== parsed) throw new Error("external descriptor must be an object");
  const packageId = parsed.packageId; const skillPath = parsed.skillPath;
  if (parsed.schema !== "ExternalPackageDescriptorV1" || !ownKeys(parsed, ["schema", "packageId", "skillPath", "connectionRecipes"]) || !isText(packageId) || !isText(skillPath) || !skillPath.endsWith("/")) throw new Error("external descriptor shape is invalid");
  if (metadata.packageId !== undefined && packageId !== metadata.packageId) throw new Error("external descriptor package ID changed");
  const root = dirname(source.descriptorPath); const skillRoot = join(root, skillPath); const relativeSkill = relative(root, skillRoot).split(sep).join("/");
  if (relativeSkill.length === 0 || relativeSkill.startsWith("../") || relativeSkill === ".." || relativeSkill.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("external descriptor skill path escapes its root");
  const skillManifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: `file://${skillRoot}`, packageId, label: metadata.label, license: metadata.license });
  const rawRecipes = parsed.connectionRecipes;
  if (rawRecipes !== undefined && !Array.isArray(rawRecipes)) throw new Error("external descriptor recipes are invalid");
  const recipes: PackageConnectionRecipeContributionV1[] = (rawRecipes ?? []).map((entry, index) => {
    if (entry === null || Array.isArray(entry) || Object(entry) !== entry) throw new Error(`external descriptor recipe ${index} is invalid`);
    const contributionId = entry.contributionId; const label = entry.label; const protocol = entry.protocol; const sourceUrl = entry.source;
    // SAFETY: the allowlist and string guard establish that this value is one of the closed ToolProtocolV1 literals.
    if (!ownKeys(entry, ["contributionId", "label", "protocol", "source"]) || !isText(contributionId) || !isText(label) || !isText(protocol) || !protocols.has(protocol as ToolProtocolV1) || !isText(sourceUrl) || !safeSource(sourceUrl)) throw new Error(`external descriptor recipe ${index} is invalid`);
    // SAFETY: the identical closed-set check immediately above validates the protocol cast.
    return { kind: "connection_recipe", contributionId, label, protocol: protocol as ToolProtocolV1, source: sourceUrl };
  });
  if (recipes.length > 64) throw new Error("external descriptor recipes are invalid");
  const contributions = [...skillManifest.contributions, ...recipes]; const unsigned = { schema: "PackageManifestV1" as const, packageId, revision: 1, label: metadata.label, source: { kind: "external_descriptor" as const, descriptorPath: source.descriptorPath, rootPath: skillRoot, locator: `file://${source.descriptorPath}` }, license: metadata.license, rootSha256: "", sourceDigest: descriptorHash, contributions };
  return Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") });
};
