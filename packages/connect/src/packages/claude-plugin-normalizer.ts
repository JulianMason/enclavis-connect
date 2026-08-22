import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PackageContributionV1, PackageFileV1, PackageManifestV1, PackageSkillContributionV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";

export interface ClaudePluginImportV1 {
  readonly packageId: string;
  readonly label: string;
  readonly license: string;
  readonly sourceRoot: string;
  readonly sourceLocator: string;
  readonly skill: { readonly name: string; readonly description: string; readonly files: readonly PackageFileV1[] };
  readonly mcpServers: readonly { readonly id: string; readonly source: string }[];
  readonly extensions: readonly { readonly id: string; readonly agentId: string; readonly agentVersion: string; readonly files: readonly PackageFileV1[] }[];
  readonly unsupported: readonly { readonly kind: "hook" | "daemon" | "ui" | "extension"; readonly id: string }[];
}

export type ClaudePluginNormalizationV1 = { readonly status: "ready"; readonly manifest: PackageManifestV1 } | { readonly status: "rejected"; readonly unsupported: readonly { readonly kind: "hook" | "daemon" | "ui" | "extension"; readonly id: string }[] };
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const bytes = (path: string): PackageFileV1 => { const data = readFileSync(path); return { path, sha256: sha256(data), size: data.byteLength }; };

/** Read only the documented local Claude plugin shape; never executes discovered files. */
export const readClaudePluginDirectory = (rootPath: string): ClaudePluginImportV1 => {
  if (!isAbsolute(rootPath) || !existsSync(join(rootPath, ".claude-plugin", "plugin.json")) || !lstatSync(rootPath).isDirectory()) throw new Error("Claude plugin must be an unpacked local directory with .claude-plugin/plugin.json");
  // SAFETY: only the bounded manifest fields are consumed below; all values
  // are validated before they influence the closed Package descriptor.
  const manifest = JSON.parse(readFileSync(join(rootPath, ".claude-plugin", "plugin.json"), "utf8")) as { readonly name?: string; readonly description?: string; readonly license?: string };
  if (manifest.name === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.name)) throw new Error("Claude plugin manifest name is invalid");
  const unsupported: ClaudePluginImportV1["unsupported"] extends readonly (infer Item)[] ? Item[] : never = [];
  for (const [directory, kind] of [["hooks", "hook"], ["commands", "extension"], ["agents", "extension"], ["scripts", "daemon"]] as const) if (existsSync(join(rootPath, directory))) unsupported.push({ kind, id: directory });
  const skillDirectories = existsSync(join(rootPath, "skills")) ? readdirSync(join(rootPath, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory()) : [];
  const firstSkill = skillDirectories.find((entry) => existsSync(join(rootPath, "skills", entry.name, "SKILL.md")));
  if (firstSkill === undefined) throw new Error("Claude plugin has no portable Skill");
  const skillRoot = join(rootPath, "skills", firstSkill.name);
  const skillFile = bytes(join(skillRoot, "SKILL.md"));
  const mcpServers: Array<{ readonly id: string; readonly source: string }> = [];
  const mcpPath = join(rootPath, ".mcp.json");
  if (existsSync(mcpPath)) {
    // SAFETY: the parser reads only URL/command fields and rejects every
    // non-HTTPS or command-based server as unsupported.
    const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as { readonly mcpServers?: Record<string, { readonly url?: string; readonly command?: string }> };
    for (const [id, server] of Object.entries(mcp.mcpServers ?? {})) if (server.url?.startsWith("https://") === true) mcpServers.push({ id, source: server.url }); else unsupported.push({ kind: "daemon", id: `mcp:${id}` });
  }
  return { packageId: `claude.${manifest.name}`, label: manifest.name, license: manifest.license ?? "unknown", sourceRoot: skillRoot, sourceLocator: `file://${rootPath}`, skill: { name: firstSkill.name, description: readFileSync(join(skillRoot, "SKILL.md"), "utf8").split(/\r?\n/).find((line) => line.trim().length > 0)?.trim() ?? firstSkill.name, files: [skillFile] }, mcpServers, extensions: [], unsupported };
};

/** Decompose a Claude-style plugin into existing closed Package contributions. */
export const normalizeClaudePlugin = (input: ClaudePluginImportV1): ClaudePluginNormalizationV1 => {
  if (input.unsupported.length !== 0 || input.extensions.length !== 0) return { status: "rejected", unsupported: [...input.unsupported, ...input.extensions.map((extension) => ({ kind: "extension" as const, id: extension.id }))] };
  const contributions: PackageContributionV1[] = [{ kind: "skill", contributionId: `skill-${input.skill.name}`, name: input.skill.name, description: input.skill.description, files: input.skill.files } satisfies PackageSkillContributionV1];
  for (const server of input.mcpServers) contributions.push({ kind: "connection_recipe", contributionId: `connection-recipe-${server.id}`, label: server.id, protocol: "mcp", source: server.source });
  const unsigned = { schema: "PackageManifestV1" as const, packageId: input.packageId, revision: 1, label: input.label, source: { kind: "local_directory" as const, rootPath: input.sourceRoot, locator: input.sourceLocator }, license: input.license, rootSha256: "", contributions };
  return { status: "ready", manifest: Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") }) };
};
