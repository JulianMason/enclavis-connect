import { createHash } from "node:crypto";
import { lstatSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import type { PackageConnectionRecipeContributionV1, PackageManifestV1, PackageSourceInputV1, ToolProtocolV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

const maximumDescriptorBytes = 256 * 1024;
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const protocols = new Set<ToolProtocolV1>(["mcp", "openapi", "graphql", "discovery", "website", "custom"]);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const safeSource = (value: string): boolean => {
  try {
    const url = new URL(value);
    if (url.username.length !== 0 || url.password.length !== 0) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(url.hostname);
  } catch { return false; }
};

export type ExternalDescriptorPackageSourceInputV1 = Extract<PackageSourceInputV1, { kind: "external_descriptor" }>;

const ownKeys = (value: Record<string, unknown>, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));

/** Reads a bounded, file-only external descriptor and folds it into the normal Package manifest. */
export const normalizeExternalPackageDescriptor = (source: ExternalDescriptorPackageSourceInputV1, metadata: { readonly packageId?: string; readonly label: string; readonly license: string }): PackageManifestV1 => {
  if (!isAbsolute(source.descriptorPath)) throw new Error("external descriptor path must be absolute");
  const descriptorStat = lstatSync(source.descriptorPath);
  if (!descriptorStat.isFile() || descriptorStat.isSymbolicLink() || descriptorStat.size > maximumDescriptorBytes) throw new Error("external descriptor must be a bounded regular file");
  const descriptorBytes = readFileSync(source.descriptorPath);
  const descriptorHash = sha256(descriptorBytes);
  const parsed: unknown = JSON.parse(descriptorBytes.toString("utf8"));
  if (parsed === null || Array.isArray(parsed) || Object(parsed) !== parsed) throw new Error("external descriptor must be an object");
  const value = parsed as Record<string, unknown>;
  if (value.schema !== "ExternalPackageDescriptorV1" || !ownKeys(value, ["schema", "packageId", "skillPath", "connectionRecipes"]) || !text(value.packageId) || !text(value.skillPath) || !value.skillPath.endsWith("/")) throw new Error("external descriptor shape is invalid");
  if (metadata.packageId !== undefined && value.packageId !== metadata.packageId) throw new Error("external descriptor package ID changed");
  const root = dirname(source.descriptorPath);
  const skillRoot = join(root, value.skillPath);
  const relativeSkill = relative(root, skillRoot).split(sep).join("/");
  if (relativeSkill.length === 0 || relativeSkill.startsWith("../") || relativeSkill === ".." || relativeSkill.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("external descriptor skill path escapes its root");
  const skillManifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: `file://${skillRoot}`, packageId: value.packageId, label: metadata.label, license: metadata.license });
  const rawRecipes = value.connectionRecipes === undefined ? [] : value.connectionRecipes;
  if (!Array.isArray(rawRecipes) || rawRecipes.length > 64) throw new Error("external descriptor recipes are invalid");
  const recipes: PackageConnectionRecipeContributionV1[] = rawRecipes.map((entry, index) => {
    if (entry === null || Array.isArray(entry) || Object(entry) !== entry) throw new Error(`external descriptor recipe ${index} is invalid`);
    const recipe = entry as Record<string, unknown>;
    if (!ownKeys(recipe, ["contributionId", "label", "protocol", "source"]) || !text(recipe.contributionId) || !text(recipe.label) || !text(recipe.protocol) || !protocols.has(recipe.protocol as ToolProtocolV1) || !text(recipe.source) || !safeSource(recipe.source)) throw new Error(`external descriptor recipe ${index} is invalid`);
    return { kind: "connection_recipe", contributionId: recipe.contributionId, label: recipe.label, protocol: recipe.protocol as ToolProtocolV1, source: recipe.source };
  });
  const contributions = [...skillManifest.contributions, ...recipes];
  const unsigned = { schema: "PackageManifestV1" as const, packageId: value.packageId, revision: 1, label: metadata.label, source: { kind: "local_directory" as const, rootPath: skillRoot, locator: `file://${source.descriptorPath}` }, license: metadata.license, rootSha256: "", sourceDigest: descriptorHash, contributions };
  return Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") });
};
