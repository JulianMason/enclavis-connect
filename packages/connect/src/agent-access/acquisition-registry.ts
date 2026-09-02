import { createHash } from "node:crypto";

export type AgentAcquisition = {
  readonly agentId: string;
  readonly displayName: string;
  readonly officialUrl: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly packageIdentity: string;
  readonly sha256: string;
  readonly installer: "official_signed_pkg" | "official_npm_package";
  readonly detectionBinary: string;
};

/** Pinned official acquisition records; an absent record is unsupported, never guessed. */
const records: readonly AgentAcquisition[] = [{
  agentId: "codex",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  platform: "darwin",
  architecture: "arm64",
  packageIdentity: "@openai/codex@0.152.1",
  sha256: "sha512-dSwQzl6JgsFe8L9i8xUnwRz9Vy8gn4UvXFU9xq2IJ1eC7zsSttqQ2SGq49ZZIjEyZQ0LZjCs6Bvtxort2Iyebg==",
  installer: "official_npm_package",
  detectionBinary: "codex"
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
