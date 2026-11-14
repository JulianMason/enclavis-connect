import { createHash } from "node:crypto";
import { existsSync, lstatSync, readdirSync, readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { ClaudePluginDirectorySourceV1, PackageContributionV1, PackageEngineExtensionContributionV1, PackageFileV1, PackageManifestV1, PackageSkillContributionV1, PackageUnsupportedDeclarationV1 } from "../contracts/types.js";
import { containedFilePath } from "../internal/bounded-files.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

type ClaudePluginUnsupportedV1 = PackageUnsupportedDeclarationV1;

export interface ClaudePluginImportV1 {
  readonly packageId: string;
  readonly label: string;
  readonly license: string;
  readonly sourceRoot: string;
  readonly sourceLocator: string;
  readonly sourceDigest?: string;
  readonly skill: { readonly name: string; readonly description: string; readonly files: readonly PackageFileV1[] };
  readonly mcpServers: readonly { readonly id: string; readonly source: string }[];
  readonly extensions: readonly { readonly id: string; readonly agentId: string; readonly agentVersion: string; readonly files: readonly PackageFileV1[] }[];
  readonly unsupported: readonly ClaudePluginUnsupportedV1[];
}

export type ClaudePluginNormalizationV1 = { readonly status: "ready"; readonly manifest: PackageManifestV1; readonly unsupported: readonly ClaudePluginUnsupportedV1[] } | { readonly status: "rejected"; readonly unsupported: readonly ClaudePluginUnsupportedV1[] };
interface ClaudePluginDirectoryNormalizationV1 { readonly manifest: PackageManifestV1; readonly snapshotRootPath: string }
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const maximumEvidenceFileBytes = 2 * 1024 * 1024;
const maximumEvidenceBytes = 16 * 1024 * 1024;
const isSafeMcpSource = (value: string): boolean => {
  try {
    const url = new URL(value);
    if (url.username.length !== 0 || url.password.length !== 0) return false;
    if (url.protocol === "https:") return true;
    return url.protocol === "http:" && (url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]");
  } catch { return false; }
};
const unsupportedSourceDigest = (rootPath: string, entries: readonly string[]): string => {
  const evidence: Array<{ readonly path: string; readonly sha256: string; readonly size: number }> = [];
  let total = 0;
  const visit = (path: string, relativePath: string): void => {
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`Claude plugin symlink is unsupported: ${relativePath}`);
    if (stat.isDirectory()) {
      for (const child of readdirSync(path, { withFileTypes: true }).sort((left, right) => left.name.localeCompare(right.name))) visit(join(path, child.name), `${relativePath}/${child.name}`);
      return;
    }
    if (!stat.isFile() || stat.size > maximumEvidenceFileBytes || (total += stat.size) > maximumEvidenceBytes) throw new Error(`Claude plugin unsupported surface is too large: ${relativePath}`);
    const bytes = readFileSync(path);
    evidence.push({ path: relativePath, sha256: sha256(bytes), size: bytes.byteLength });
  };
  for (const entry of [...entries].sort()) visit(join(rootPath, entry), entry);
  return sha256(canonicalJson(evidence) ?? "");
};
const packageFile = (rootPath: string, sourcePath: string, projectedPath = sourcePath): PackageFileV1 => {
  if (sourcePath.length === 0 || sourcePath.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("Claude plugin file path is unsafe");
  const path = containedFilePath(rootPath, sourcePath);
  const stat = lstatSync(path);
  if (stat.size > maximumEvidenceFileBytes) throw new Error("Claude plugin file is too large");
  const bytes = readFileSync(path);
  if (bytes.byteLength !== stat.size) throw new Error("Claude plugin file changed while it was read");
  return { path: projectedPath, sourcePath, sha256: sha256(bytes), size: bytes.byteLength, executable: (stat.mode & 0o111) !== 0 };
};

/** Read only the documented local Claude plugin shape; never executes discovered files. */
export const readClaudePluginDirectory = (rootPath: string, sourceLocator = `file://${rootPath}`): ClaudePluginImportV1 => {
  if (!isAbsolute(rootPath) || !existsSync(join(rootPath, ".claude-plugin", "plugin.json")) || !lstatSync(rootPath).isDirectory()) throw new Error("Claude plugin must be an unpacked local directory with .claude-plugin/plugin.json");
  const pluginRootEntries = readdirSync(rootPath, { withFileTypes: true });
  const unsupported: ClaudePluginImportV1["unsupported"] extends readonly (infer Item)[] ? Item[] : never = [];
  for (const entry of pluginRootEntries) {
    const path = join(rootPath, entry.name);
    const stat = lstatSync(path);
    if (stat.isSymbolicLink()) throw new Error(`Claude plugin symlink is unsupported: ${entry.name}`);
    if (entry.name === ".claude-plugin" || entry.name === "skills" || entry.name === ".mcp.json" || entry.name === "hooks" || entry.name === "commands" || entry.name === "agents" || entry.name === "scripts") continue;
    const installSurface = /^(install|setup|postinstall)(\.|$)/i.test(entry.name) || entry.name === "Makefile" || entry.name === "package.json";
    unsupported.push({ kind: installSurface ? "install_script" : "unknown_file", id: entry.name });
  }
  const sourceDigest = unsupportedSourceDigest(rootPath, pluginRootEntries.map((entry) => entry.name).filter((name) => name !== "skills"));
  // SAFETY: only the bounded manifest fields are consumed below; all values
  // are validated before they influence the closed Package descriptor.
  const manifest = JSON.parse(readFileSync(join(rootPath, ".claude-plugin", "plugin.json"), "utf8")) as { readonly name?: string; readonly description?: string; readonly license?: string };
  if (manifest.name === undefined || !/^[a-z0-9][a-z0-9-]*$/.test(manifest.name)) throw new Error("Claude plugin manifest name is invalid");
  for (const [directory, kind] of [["hooks", "hook"], ["commands", "extension"], ["scripts", "daemon"]] as const) if (existsSync(join(rootPath, directory))) unsupported.push({ kind, id: directory });
  const skillDirectories = existsSync(join(rootPath, "skills")) ? readdirSync(join(rootPath, "skills"), { withFileTypes: true }).filter((entry) => entry.isDirectory() && existsSync(join(rootPath, "skills", entry.name, "SKILL.md"))) : [];
  if (skillDirectories.length === 0) throw new Error("Claude plugin has no portable Skill");
  if (skillDirectories.length > 1) throw new Error("Claude plugin contains multiple Skills; import them separately");
  const skillRoot = join(rootPath, "skills", skillDirectories[0].name);
  const skillManifest = normalizeSkillDirectory({ rootPath: skillRoot, locator: `file://${skillRoot}`, packageId: `claude.${manifest.name}`, label: manifest.name, license: manifest.license ?? "unknown" });
  const skill = skillManifest.contributions.find((contribution): contribution is PackageSkillContributionV1 => contribution.kind === "skill");
  if (skill === undefined) throw new Error("Claude plugin has no portable Skill");
  const mcpServers: Array<{ readonly id: string; readonly source: string }> = [];
  const skillFiles = skill.files.map((file) => ({ ...file, sourcePath: `skills/${skillDirectories[0].name}/${file.path}` }));
  const extensions: ClaudePluginImportV1["extensions"][number][] = [];
  const agentsRoot = join(rootPath, "agents");
  if (existsSync(agentsRoot)) {
    const agentEntries = readdirSync(agentsRoot, { withFileTypes: true });
    const markdown = agentEntries.filter((entry) => entry.isFile() && entry.name.endsWith(".md"));
    const other = agentEntries.filter((entry) => !entry.isFile() || !entry.name.endsWith(".md"));
    if (markdown.length === 1 && other.length === 0) {
      const agent = markdown[0];
      extensions.push({ id: `agent-${agent.name.slice(0, -3)}`, agentId: "claude-code", agentVersion: "2.1.238", files: [packageFile(rootPath, `.claude-plugin/plugin.json`), packageFile(rootPath, `agents/${agent.name}`)] });
    } else unsupported.push({ kind: "extension", id: "agents" });
  }
  const mcpPath = join(rootPath, ".mcp.json");
  if (existsSync(mcpPath)) {
    try {
      // SAFETY: the parser reads only URL/command fields; remote sources must
      // use HTTPS, with HTTP allowed only for loopback test/local services.
      const mcp = JSON.parse(readFileSync(mcpPath, "utf8")) as { readonly mcpServers?: Record<string, { readonly url?: string; readonly command?: string }> };
      if (mcp.mcpServers === undefined || Object.prototype.toString.call(mcp.mcpServers) !== "[object Object]") throw new Error("invalid mcp server map");
      for (const [id, server] of Object.entries(mcp.mcpServers)) if (server.url !== undefined && isSafeMcpSource(server.url)) mcpServers.push({ id, source: server.url }); else unsupported.push({ kind: "daemon", id: `mcp:${id}` });
    } catch {
      unsupported.push({ kind: "daemon", id: "mcp:invalid" });
    }
  }
  return { packageId: `claude.${manifest.name}`, label: manifest.name, license: manifest.license ?? "unknown", sourceRoot: rootPath, sourceLocator, sourceDigest, skill: { name: skill.name, description: skill.description, files: skillFiles }, mcpServers, extensions, unsupported };
};

export const normalizeClaudePluginDirectory = (source: ClaudePluginDirectorySourceV1): ClaudePluginDirectoryNormalizationV1 => {
  const normalized = normalizeClaudePlugin(readClaudePluginDirectory(source.rootPath, source.locator));
  if (normalized.status !== "ready") throw new Error("Claude plugin has no supported Package content");
  if (normalized.manifest.source.kind !== "local_directory") throw new Error("Claude plugin source is not local");
  return { manifest: normalized.manifest, snapshotRootPath: source.rootPath };
};

/** Decompose a Claude-style plugin into existing closed Package contributions. */
export const normalizeClaudePlugin = (input: ClaudePluginImportV1): ClaudePluginNormalizationV1 => {
  const unsupported = [...input.unsupported, ...input.extensions.filter((extension) => extension.agentId !== "claude-code" || extension.agentVersion !== "2.1.238").map((extension) => ({ kind: "extension" as const, id: extension.id }))];
  if (input.skill.files.length === 0) return { status: "rejected", unsupported: [...unsupported, { kind: "extension", id: "no-portable-skill" }] };
  const contributions: PackageContributionV1[] = [{ kind: "skill", contributionId: `skill-${input.skill.name}`, name: input.skill.name, description: input.skill.description, files: input.skill.files } satisfies PackageSkillContributionV1];
  for (const extension of input.extensions.filter((candidate) => candidate.agentId === "claude-code" && candidate.agentVersion === "2.1.238")) contributions.push({ kind: "engine_extension", contributionId: `extension-${extension.id}`, agentId: extension.agentId, agentVersion: extension.agentVersion, files: extension.files } satisfies PackageEngineExtensionContributionV1);
  for (const server of input.mcpServers) contributions.push({ kind: "connection_recipe", contributionId: `connection-recipe-${server.id}`, label: server.id, protocol: "mcp", source: server.source });
  const base = { schema: "PackageManifestV1" as const, packageId: input.packageId, revision: 1, label: input.label, source: { kind: "local_directory" as const, rootPath: input.sourceRoot, locator: input.sourceLocator }, license: input.license, rootSha256: "", contributions };
  const withSourceDigest = input.sourceDigest === undefined ? base : { ...base, sourceDigest: input.sourceDigest };
  const unsigned = unsupported.length === 0 ? withSourceDigest : { ...withSourceDigest, unsupported };
  return { status: "ready", manifest: Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") }), unsupported };
};
