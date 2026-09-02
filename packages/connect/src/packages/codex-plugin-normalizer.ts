import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { PackageContributionV1, PackageExecutableIntegrationContributionV1, PackageManifestV1, PackageSkillContributionV1, PackageUnsupportedDeclarationV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";
import { normalizeSkillDirectory } from "./skill-normalizer.js";

export interface CodexPluginDirectorySourceV1 { readonly rootPath: string; readonly locator: string }
const sha256 = (value: string | Uint8Array): string => createHash("sha256").update(value).digest("hex");
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const digest = (value: unknown): string => sha256(canonicalJson(value) ?? "");
const safeRelative = (value: unknown): value is string => typeof value === "string" && value.length > 0 && value.startsWith("./") && !value.split("/").some((part) => part === "" || part === "." || part === "..");
const localExecutable = (id: string, value: Record<string, unknown>, rootPath: string): PackageExecutableIntegrationContributionV1 | undefined => {
  const metadata = value["x-enclavis-connect"];
  if (!record(metadata) || metadata.trustedLocal !== true || typeof metadata.integrationId !== "string" || !safeRelative(metadata.entryPoint) || !record(metadata.runtime) || (metadata.runtime.kind !== "node" && metadata.runtime.kind !== "binary") || typeof metadata.runtime.version !== "string" || typeof metadata.packageRevision !== "string" || typeof metadata.packageDigest !== "string") return undefined;
  const entryPoint = join(rootPath, metadata.entryPoint.slice(2));
  if (!existsSync(entryPoint) || !lstatSync(entryPoint).isFile()) return undefined;
  const bytes = readFileSync(entryPoint);
  const admittedFiles = [{ path: metadata.entryPoint.slice(2), sha256: sha256(bytes), size: bytes.byteLength, executable: (lstatSync(entryPoint).mode & 0o111) !== 0 }];
  const runtime = { kind: metadata.runtime.kind, version: metadata.runtime.version } as { readonly kind: "node" | "binary"; readonly version: string };
  const identity = { id, entryPoint: metadata.entryPoint, runtime, packageRevision: metadata.packageRevision, packageDigest: metadata.packageDigest, admittedFiles };
  return { kind: "executable_integration", contributionId: `executable-${id}`, integrationId: metadata.integrationId, manifestDigest: metadata.packageDigest, admittedTreeDigest: digest(identity), bundleDigest: digest(admittedFiles), dependencyLockDigest: metadata.packageDigest, sbomDigest: metadata.packageDigest, contractDigest: digest(metadata), compatibilityDigest: digest({ runtime, operations: metadata.operations }), admittedFiles, entryPoint: metadata.entryPoint, runtime, allowedHosts: Array.isArray(metadata.allowedHosts) ? metadata.allowedHosts.filter((host): host is string => typeof host === "string") : [], filesystem: { readPaths: record(metadata.filesystem) && Array.isArray(metadata.filesystem.readPaths) ? metadata.filesystem.readPaths.filter((path): path is string => typeof path === "string") : [], writePaths: record(metadata.filesystem) && Array.isArray(metadata.filesystem.writePaths) ? metadata.filesystem.writePaths.filter((path): path is string => typeof path === "string") : [] }, storage: { readPaths: [], writePaths: [] }, credentialFields: Array.isArray(metadata.credentialFields) ? metadata.credentialFields.filter((field): field is string => typeof field === "string") : [], rawSecretFields: [], operations: Array.isArray(metadata.operations) ? metadata.operations.filter((operation): operation is string => typeof operation === "string") : [] };
};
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
    for (const [id, value] of Object.entries(servers)) if (record(value) && typeof value.command === "string") {
      const executable = localExecutable(id, value, source.rootPath);
      if (executable === undefined) unsupported.push({ kind: "daemon", id: `mcp:${id}:unverified-local-executable` }); else contributions.push(executable);
    } else if (!record(value) || typeof value.url !== "string" || !/^https:\/\//.test(value.url)) unsupported.push({ kind: "daemon", id: `mcp:${id}` });
  }
  if (contributions.length === 0) throw new Error("Codex plugin has no portable content");
  const base = { schema: "PackageManifestV1" as const, packageId: `codex.${name}`, revision: 1, label: name, source: { kind: "local_directory" as const, rootPath: source.rootPath, locator: source.locator }, license: typeof metadata.license === "string" ? metadata.license : "unknown", rootSha256: "", contributions, ...(unsupported.length === 0 ? {} : { unsupported }) };
  return { manifest: Object.freeze({ ...base, rootSha256: sha256(JSON.stringify({ ...base, rootSha256: undefined })) }), unsupported };
};
