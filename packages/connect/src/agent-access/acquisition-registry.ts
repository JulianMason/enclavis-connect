import { createHash } from "node:crypto";

type AgentAcquisitionBase = {
  readonly agentId: string;
  readonly displayName: string;
  readonly officialUrl: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly detectionBinary: string;
};
export type AgentAcquisition = AgentAcquisitionBase & ({
  readonly distribution: "npm";
  readonly registryUrl: string;
  readonly packageIdentity: string;
  readonly packageVersion: string;
  readonly packageIntegrity: `sha512-${string}`;
  readonly platformPackageIdentity: string;
  readonly platformPackageVersion: string;
  readonly platformPackageIntegrity: `sha512-${string}`;
  readonly installer: "official_npm_package";
} | {
  readonly distribution: "archive";
  readonly archiveUrl: string;
  readonly archiveVersion: string;
  readonly archiveSha256: string;
  readonly publisher: string;
  readonly signingIdentity: string;
  readonly notarizationIdentity: string;
  readonly executableRelativePath: string;
  readonly installer: "official_archive";
});
export const isSafeArchiveExecutablePath = (value: string): boolean => value.length > 0 && value !== "." && value !== ".." && !/^(?:[A-Za-z]:[\\/]|[\\/]|~)/.test(value) && !/[\\/\0]/.test(value);

/** Pinned official acquisition records; an absent record is unsupported, never guessed. */
const records: readonly AgentAcquisition[] = [{
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "arm64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.152.1",
  packageIntegrity: "sha512-dSwQzl6JgsFe8L9i8xUnwRz9Vy8gn4UvXFU9xq2IJ1eC7zsSttqQ2SGq49ZZIjEyZQ0LZjCs6Bvtxort2Iyebg==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.152.1-darwin-arm64",
  platformPackageIntegrity: "sha512-H8i0uZHILM0Z2Ep+MryCF5rGXmXjmXTzXf5ZK6bobKtZc2yfomi42ZrQWuYQ5P02H0oLG7B5jLaSWZQ+VFgjbA==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "darwin",
  architecture: "arm64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.40.1/kimi-code-darwin-arm64.zip",
  archiveVersion: "0.40.1",
  archiveSha256: "113b2c5ed53e3eae8e85f0a83b6be5b1b31c881a7d111aea48b58d07a7e1d7dd",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit 0d45ddd (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; notarization identity not published",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}];

export const findAgentAcquisition = (agentId: string, platform = process.platform, architecture = process.arch): AgentAcquisition | undefined => records.find((record) => record.agentId === agentId && record.platform === platform && record.architecture === architecture);
export const acquisitionRegistryDigest = (): string => createHash("sha256").update(JSON.stringify(records)).digest("hex");

export type AcquisitionResult =
  | { readonly status: "available"; readonly record: AgentAcquisition }
  | { readonly status: "unsupported"; readonly reason: "no_pinned_official_record" | "platform_not_supported" };

/** Admission is data-only; installation is intentionally not implied by lookup. */
export const prepareAgentAcquisition = (agentId: string): AcquisitionResult => {
  const record = records.find((candidate) => candidate.agentId === agentId);
  if (record === undefined) return { status: "unsupported", reason: "no_pinned_official_record" };
  return record.platform === process.platform && record.architecture === process.arch
    ? { status: "available", record }
    : { status: "unsupported", reason: "platform_not_supported" };
};
