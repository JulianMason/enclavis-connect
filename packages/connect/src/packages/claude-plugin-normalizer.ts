import { createHash } from "node:crypto";
import type { PackageContributionV1, PackageEngineExtensionContributionV1, PackageFileV1, PackageManifestV1, PackageSkillContributionV1 } from "../contracts/types.js";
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
  readonly unsupported: readonly { readonly kind: "hook" | "daemon" | "ui"; readonly id: string }[];
}

export type ClaudePluginNormalizationV1 = { readonly status: "ready"; readonly manifest: PackageManifestV1 } | { readonly status: "rejected"; readonly unsupported: readonly { readonly kind: "hook" | "daemon" | "ui"; readonly id: string }[] };
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");

/** Decompose a Claude-style plugin into existing closed Package contributions. */
export const normalizeClaudePlugin = (input: ClaudePluginImportV1): ClaudePluginNormalizationV1 => {
  if (input.unsupported.length !== 0) return { status: "rejected", unsupported: input.unsupported };
  const contributions: PackageContributionV1[] = [{ kind: "skill", contributionId: `skill-${input.skill.name}`, name: input.skill.name, description: input.skill.description, files: input.skill.files } satisfies PackageSkillContributionV1];
  for (const server of input.mcpServers) contributions.push({ kind: "connection_recipe", contributionId: `connection-recipe-${server.id}`, label: server.id, protocol: "mcp", source: server.source });
  for (const extension of input.extensions) {
    if (extension.agentId !== "claude-code" || extension.agentVersion !== "2.1.235") return { status: "rejected", unsupported: [{ kind: "ui", id: `uncertified-extension:${extension.id}` }] };
    contributions.push({ kind: "engine_extension", contributionId: `engine-extension-${extension.id}`, agentId: extension.agentId, files: extension.files } satisfies PackageEngineExtensionContributionV1);
  }
  const unsigned = { schema: "PackageManifestV1" as const, packageId: input.packageId, revision: 1, label: input.label, source: { kind: "local_directory" as const, rootPath: input.sourceRoot, locator: input.sourceLocator }, license: input.license, rootSha256: "", contributions };
  return { status: "ready", manifest: Object.freeze({ ...unsigned, rootSha256: sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "") }) };
};
