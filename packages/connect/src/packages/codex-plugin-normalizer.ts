import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PackageContributionV1, PackageManifestV1, PackageSkillContributionV1, PackageUnsupportedDeclarationV1 } from "../contracts/types.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

export interface CodexPluginDirectorySourceV1 { readonly rootPath: string; readonly locator: string }
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** Reads only portable Codex plugin surfaces; runtime commands are never adopted. */
export const normalizeCodexPluginDirectory = (source: CodexPluginDirectorySourceV1): { readonly manifest: PackageManifestV1; readonly unsupported: readonly PackageUnsupportedDeclarationV1[] } => {
  if (!isAbsolute(source.rootPath) || !lstatSync(source.rootPath).isDirectory()) throw new Error("Codex plugin root is not a directory");
  const manifestPath = join(source.rootPath, ".codex-plugin", "plugin.json");
  if (!existsSync(manifestPath)) throw new Error("Codex plugin manifest is missing");
  const metadata = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  const name = metadata.name;
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9-]*$/.test(name)) throw new Error("Codex plugin manifest name is invalid");
  const unsupported: PackageUnsupportedDeclarationV1[] = [];
  for (const entry of readdirSync(source.rootPath)) if (!entry.startsWith(".codex-plugin") && entry !== "skills" && entry !== ".mcp.json" && entry !== "mcp.json") unsupported.push({ kind: "unknown_file", id: entry });
  const skillsRoot = join(source.rootPath, "skills");
  const skills = existsSync(skillsRoot) ? readdirSync(skillsRoot).filter((entry) => existsSync(join(skillsRoot, entry, "SKILL.md"))) : [];
  const contributions: PackageContributionV1[] = [];
  for (const skillName of skills) {
    const normalized = normalizeSkillDirectory({ rootPath: join(skillsRoot, skillName), locator: `file://${join(skillsRoot, skillName)}`, packageId: `codex.${name}`, label: name, license: typeof metadata.license === "string" ? metadata.license : "unknown" });
    const skill = normalized.contributions.find((entry): entry is PackageSkillContributionV1 => entry.kind === "skill");
    if (skill !== undefined) contributions.push(skill);
  }
  for (const file of [".mcp.json", "mcp.json"]) if (existsSync(join(source.rootPath, file))) {
    const parsed = JSON.parse(readFileSync(join(source.rootPath, file), "utf8")) as Record<string, unknown>;
    const servers = record(parsed.mcpServers) ? parsed.mcpServers : {};
    for (const [id, value] of Object.entries(servers)) if (record(value) && typeof value.url === "string" && /^https:\/\//.test(value.url)) contributions.push({ kind: "connection_recipe", contributionId: `connection-recipe-${id}`, label: id, protocol: "mcp", source: value.url });
    for (const [id, value] of Object.entries(servers)) if (!record(value) || typeof value.url !== "string" || !/^https:\/\//.test(value.url)) unsupported.push({ kind: "daemon", id: `mcp:${id}` });
  }
  if (contributions.length === 0) throw new Error("Codex plugin has no portable content");
  const base = { schema: "PackageManifestV1" as const, packageId: `codex.${name}`, revision: 1, label: name, source: { kind: "local_directory" as const, rootPath: source.rootPath, locator: source.locator }, license: typeof metadata.license === "string" ? metadata.license : "unknown", rootSha256: "", contributions, ...(unsupported.length === 0 ? {} : { unsupported }) };
  return { manifest: Object.freeze({ ...base, rootSha256: sha256(JSON.stringify({ ...base, rootSha256: undefined })) }), unsupported };
};
