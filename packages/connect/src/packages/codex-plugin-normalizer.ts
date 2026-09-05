import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PackageContributionV1, PackageManifestV1, PackageSkillContributionV1, PackageUnsupportedDeclarationV1 } from "../contracts/types.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

export interface CodexPluginDirectorySourceV1 { readonly rootPath: string; readonly locator: string }
interface CodexPluginMetadataV1 { readonly name: string; readonly license: string }
interface CodexMcpDeclarationV1 { readonly id: string; readonly url?: string }
interface CodexPluginNormalizationV1 { readonly manifest: PackageManifestV1; readonly unsupported: readonly PackageUnsupportedDeclarationV1[] }
type CodexJsonValueV1 = null | boolean | number | string | readonly CodexJsonValueV1[] | { readonly [key: string]: CodexJsonValueV1 };
type CodexPluginMetadataJsonV1 = { readonly name: string; readonly license?: string } & { readonly [key: string]: CodexJsonValueV1 };
type CodexMcpDocumentJsonV1 = { readonly mcpServers: { readonly [key: string]: CodexJsonValueV1 } } & { readonly [key: string]: CodexJsonValueV1 };
type CodexMcpServerJsonV1 = { readonly url?: string } & { readonly [key: string]: CodexJsonValueV1 };
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const isCodexPluginMetadata = (value: CodexJsonValueV1): value is CodexPluginMetadataJsonV1 => {
  if (typeof value !== "object" || value === null || Array.isArray(value) || !("name" in value) || typeof value.name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(value.name)) return false;
  return !("license" in value) || typeof value.license === "string";
};
const decodePluginMetadata = (text: string): CodexPluginMetadataV1 => {
  const value: CodexJsonValueV1 = JSON.parse(text);
  if (!isCodexPluginMetadata(value)) throw new Error("Codex plugin metadata is invalid");
  return { name: value.name, license: value.license ?? "unknown" };
};
const isCodexMcpDocument = (value: CodexJsonValueV1): value is CodexMcpDocumentJsonV1 => typeof value === "object" && value !== null && !Array.isArray(value) && "mcpServers" in value && typeof value.mcpServers === "object" && value.mcpServers !== null && !Array.isArray(value.mcpServers);
const isCodexMcpServer = (value: CodexJsonValueV1): value is CodexMcpServerJsonV1 => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return !("url" in value) || typeof value.url === "string";
};
const decodeMcpDeclarations = (text: string, file: string): readonly CodexMcpDeclarationV1[] => {
  const value: CodexJsonValueV1 = JSON.parse(text);
  if (!isCodexMcpDocument(value)) throw new Error(`Codex plugin MCP server map is invalid: ${file}`);
  return Object.entries(value.mcpServers).map(([id, server]) => {
    if (!isCodexMcpServer(server)) return { id };
    return server.url === undefined ? { id } : { id, url: server.url };
  });
};
/** Reads only portable Codex plugin surfaces; runtime commands are never adopted. */
export const normalizeCodexPluginDirectory = (source: CodexPluginDirectorySourceV1): CodexPluginNormalizationV1 => {
  if (!isAbsolute(source.rootPath) || !lstatSync(source.rootPath).isDirectory()) throw new Error("Codex plugin root is not a directory");
  const manifestPath = join(source.rootPath, ".codex-plugin", "plugin.json");
  if (!existsSync(manifestPath)) throw new Error("Codex plugin manifest is missing");
  const metadata = decodePluginMetadata(readFileSync(manifestPath, "utf8"));
  const { name, license } = metadata;
  const unsupported: PackageUnsupportedDeclarationV1[] = [];
  for (const entry of readdirSync(source.rootPath)) if (!entry.startsWith(".codex-plugin") && entry !== "skills" && entry !== ".mcp.json" && entry !== "mcp.json") unsupported.push({ kind: "unknown_file", id: entry });
  const skillsRoot = join(source.rootPath, "skills");
  const skills = existsSync(skillsRoot) ? readdirSync(skillsRoot).filter((entry) => existsSync(join(skillsRoot, entry, "SKILL.md"))) : [];
  const contributions: PackageContributionV1[] = [];
  for (const skillName of skills) {
    const normalized = normalizeSkillDirectory({ rootPath: join(skillsRoot, skillName), locator: `file://${join(skillsRoot, skillName)}`, packageId: `codex.${name}`, label: name, license });
    const skill = normalized.contributions.find((entry): entry is PackageSkillContributionV1 => entry.kind === "skill");
    if (skill !== undefined) contributions.push({ ...skill, files: skill.files.map((file) => ({ ...file, sourcePath: `skills/${skillName}/${file.path}` })) });
  }
  for (const file of [".mcp.json", "mcp.json"]) if (existsSync(join(source.rootPath, file))) {
    const declarations = decodeMcpDeclarations(readFileSync(join(source.rootPath, file), "utf8"), file);
    for (const declaration of declarations) if (declaration.url?.startsWith("https://") === true) contributions.push({ kind: "connection_recipe", contributionId: `connection-recipe-${declaration.id}`, label: declaration.id, protocol: "mcp", source: declaration.url });
    for (const declaration of declarations) if (declaration.url?.startsWith("https://") !== true) unsupported.push({ kind: "daemon", id: `mcp:${declaration.id}` });
  }
  if (contributions.length === 0) throw new Error("Codex plugin has no portable content");
  const base: PackageManifestV1 = { schema: "PackageManifestV1", packageId: `codex.${name}`, revision: 1, label: name, source: { kind: "local_directory", rootPath: source.rootPath, locator: source.locator }, license, rootSha256: "", contributions };
  const manifest: PackageManifestV1 = unsupported.length === 0 ? base : { ...base, unsupported };
  return { manifest: Object.freeze({ ...manifest, rootSha256: sha256(JSON.stringify({ ...manifest, rootSha256: undefined })) }), unsupported };
};
