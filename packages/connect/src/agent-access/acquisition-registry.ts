import { createHash } from "node:crypto";

type AgentAcquisitionBase = {
  readonly agentId: string;
  readonly displayName: string;
  readonly officialUrl: string;
  readonly platform: NodeJS.Platform;
  readonly architecture: string;
  readonly detectionBinary: string;
};
export type ConnectManagedAgentAcquisition = AgentAcquisitionBase & ({
  readonly distribution: "npm";
  readonly registryUrl: string;
  readonly publisher: string;
  readonly packageIdentity: string;
  readonly packageVersion: string;
  readonly packageIntegrity: `sha512-${string}`;
  readonly platformPackageIdentity: string;
  readonly platformPackageVersion: string;
  readonly platformPackageIntegrity: `sha512-${string}`;
  /** Where the program sits inside the platform package; unset is Codex's vendor/<target>/bin folder. */
  readonly platformExecutablePath?: string;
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
export type VendorManagedAgentAcquisition = AgentAcquisitionBase & {
  /** Connect opens this official journey but never owns its binary or removal. */
  readonly acquisition: "vendor_managed_acquisition";
  readonly vendorJourneyUrl: string;
  readonly journey: string;
  /** The existing adapter is the sole deterministic verifier after return. */
  readonly detection: string;
};
export type AgentAcquisition = ConnectManagedAgentAcquisition | VendorManagedAgentAcquisition;
type AgentAcquisitionReleaseReceipt = {
  readonly distribution: "npm";
  readonly registryUrl: string;
  readonly packageIdentity: string;
  readonly packageVersion: string;
  readonly packageIntegrity: string;
  readonly platformPackageIdentity: string;
  readonly platformPackageVersion: string;
  readonly platformPackageIntegrity: string;
} | {
  readonly distribution: "archive";
  readonly archiveUrl: string;
  readonly archiveVersion: string;
  readonly archiveSha256: string;
  readonly publisher: string;
  readonly signingIdentity: string;
  readonly notarizationIdentity: string;
  readonly executableRelativePath: string;
};
export const isSafeArchiveExecutablePath = (value: string): boolean => value.length > 0 && value !== "." && value !== ".." && !/^(?:[A-Za-z]:[\\/]|[\\/]|~)/.test(value) && !/[\\/\0]/.test(value);

/**
 * Pinned official acquisition records; an absent record is unsupported, never guessed.
 * Every vendor journey also ships an Intel Mac build, so each one holds for x64 too.
 */
const records: readonly AgentAcquisition[] = ([{
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "arm64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.152.0",
  packageIntegrity: "sha512-Vx0tg/J5SbxYYGJazTtL/XySK9Dlqc5KW1MZM71NMwVci/4F1ap+FfSKPFTlrICEtOTuq3KNcWSdv9oMGdPuRw==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.152.0-darwin-arm64",
  platformPackageIntegrity: "sha512-DOnDA6EKOs+aRytYH4ffIuUutok9ovpvCNax8aaTZvBB2bKUPjUleLrP1pk+hGarddqU1ySuvXMOfp6ufXyOVQ==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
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
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "x64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.152.1",
  packageIntegrity: "sha512-dSwQzl6JgsFe8L9i8xUnwRz9Vy8gn4UvXFU9xq2IJ1eC7zsSttqQ2SGq49ZZIjEyZQ0LZjCs6Bvtxort2Iyebg==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.152.1-linux-x64",
  platformPackageIntegrity: "sha512-ar59rr3CX5j4MLMnRcHqcE0eHZPsZlmXlz37ZS2yP3BsV5pNhO+wFXTOzXFdaYmg2cALX7a3Eqv+vB2jQlXnjQ==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "arm64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.152.1",
  packageIntegrity: "sha512-dSwQzl6JgsFe8L9i8xUnwRz9Vy8gn4UvXFU9xq2IJ1eC7zsSttqQ2SGq49ZZIjEyZQ0LZjCs6Bvtxort2Iyebg==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.152.1-linux-arm64",
  platformPackageIntegrity: "sha512-qZXqf7fxn/SCmaJW6tYrzWqwcDo0gMDJjj1Pm4OtrWXR7Oc0Y2e8ngAh/Mep9iFhVbsqntY1eGLaQaXssGvFgA==",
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
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "darwin",
  architecture: "arm64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.0/kimi-code-darwin-arm64.zip",
  archiveVersion: "0.43.0",
  archiveSha256: "f5c18d9dc4fd5b0d3249ce70d6d23e9dd6c7aaee3e71cc9a49e8f64be8ceec22",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit ffa94fa (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; notarization identity not published",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "x64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.152.1",
  packageIntegrity: "sha512-dSwQzl6JgsFe8L9i8xUnwRz9Vy8gn4UvXFU9xq2IJ1eC7zsSttqQ2SGq49ZZIjEyZQ0LZjCs6Bvtxort2Iyebg==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.152.1-darwin-x64",
  platformPackageIntegrity: "sha512-M2qW7YkRx+JeSFoZQsrjgA5yNglowuNAFOwRJoIjlgeP8bsyOqPtbSolu3w4Us7IyCH8f/yuKtlt/v/MdDqbfA==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "darwin",
  architecture: "x64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.0/kimi-code-darwin-x64.zip",
  archiveVersion: "0.43.0",
  archiveSha256: "467b751a4d340f8c20e7a33b84f5bef282663c39b60bd2fc2d0bdc7820bb4788",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit ffa94fa (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; notarization identity not published",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "linux",
  architecture: "x64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.0/kimi-code-linux-x64.zip",
  archiveVersion: "0.43.0",
  archiveSha256: "559d45c2b833cfc14f1aded5002b982cbe580ceb892356e50f700f1ac5be3df3",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit ffa94fa (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; Linux has no notarization",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "linux",
  architecture: "arm64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.0/kimi-code-linux-arm64.zip",
  archiveVersion: "0.43.0",
  archiveSha256: "1f501c0fa7ec8d94246eedeca55c4c8a701c4727b6eb3612f4c4bad2e50361d5",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit ffa94fa (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; Linux has no notarization",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "darwin",
  architecture: "arm64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.1/kimi-code-darwin-arm64.zip",
  archiveVersion: "0.43.1",
  archiveSha256: "9182de94dc2651442d2124c778abcb4e07a367efe0f4d0d3bdd3e50174184702",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit 75ac010 (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; notarization identity not published",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "darwin",
  architecture: "x64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.1/kimi-code-darwin-x64.zip",
  archiveVersion: "0.43.1",
  archiveSha256: "81cfe8ab4ee12a8fe49e458bd301f87abf144e5d750d374088491dca6f35d260",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit 75ac010 (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; notarization identity not published",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "linux",
  architecture: "x64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.1/kimi-code-linux-x64.zip",
  archiveVersion: "0.43.1",
  archiveSha256: "757dd5b9eefcc9da5f903abf2b0ed07cf9f7e52a64305499b2e190df0a8d1756",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit 75ac010 (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; Linux has no notarization",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "kimi-code",
  displayName: "Kimi Code",
  officialUrl: "https://github.com/MoonshotAI/kimi-code",
  platform: "linux",
  architecture: "arm64",
  distribution: "archive",
  archiveUrl: "https://github.com/MoonshotAI/kimi-code/releases/download/%40moonshot-ai%2Fkimi-code%400.43.1/kimi-code-linux-arm64.zip",
  archiveVersion: "0.43.1",
  archiveSha256: "ec138213f6444a6958449671d648da79e6c356a18a45aace917cedc63d4f93a7",
  publisher: "Moonshot AI",
  signingIdentity: "GitHub verified release commit 75ac010 (GPG B5690EEEBB952194)",
  notarizationIdentity: "MoonshotAI/kimi-code release asset; Linux has no notarization",
  executableRelativePath: "kimi",
  installer: "official_archive",
  detectionBinary: "kimi"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "arm64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.177.3",
  packageIntegrity: "sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.177.3-darwin-arm64",
  platformPackageIntegrity: "sha512-/4rFPacshtHKmpRinmg62hWbwsz0B6Wyg9obRGdqMxrRzMMIGIgaqudqZ7mJQY2GbOa7dG251WDX8Lwq1zGEow==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "x64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.177.3",
  packageIntegrity: "sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.177.3-linux-x64",
  platformPackageIntegrity: "sha512-l6avzBA53njl5CfebGNa2PN/sYb7QrNMgb598P9SRgpGmemNGVrt3IeW8Ov4ZCsZdMzkoZvl897mBzR+RjzRmg==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "arm64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.177.3",
  packageIntegrity: "sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.177.3-linux-arm64",
  platformPackageIntegrity: "sha512-UKpOueFYuSQzb9g004tLHgrGbTTBSQ9NVU5AOLxI+urQkaXayKKrEUj5SJtnmdmm8ADSboSICNIT3EUplwoXPA==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "codex",
  distribution: "npm",
  displayName: "Codex CLI",
  officialUrl: "https://github.com/openai/codex",
  publisher: "OpenAI",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "x64",
  packageIdentity: "@openai/codex",
  packageVersion: "0.177.3",
  packageIntegrity: "sha512-BsV11FZ+jcJCSurNPJjNBellFaer9zdc9V4U5JWDnxWuwxIyk7BiC3oVY8GSk4qF0Byewn3qf55TEDUqb98LPw==",
  platformPackageIdentity: "@openai/codex",
  platformPackageVersion: "0.177.3-darwin-x64",
  platformPackageIntegrity: "sha512-ofzyeHvPpOqMtcl0W1pz3SqaC4mPsHNUe+w5agMqPE+ru1exL+w3JWpvoyxUCo5X/koE7LwvvWW0zbJPtVSR+A==",
  installer: "official_npm_package",
  detectionBinary: "codex"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "arm64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.6.7",
  packageIntegrity: "sha512-T+EDqxKaa84+A3nfkIGPg6V6GTpHe8lCbeSGCMDELCbX3D9B+IzOW4+i9diM8sOx45HVUWwgrtdYBTQQz3cTkA==",
  platformPackageIdentity: "@opencode/cli-darwin-arm64",
  platformPackageVersion: "2.6.7",
  platformPackageIntegrity: "sha512-mgAUxpX7mVpQRyMUaEFw2/bZI6GiVSr56aCCEShJGHRB+AYIG9bZhj/+v4VCITClBbUVKxu8PV1Q6F2tWAYtHw==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "x64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.6.7",
  packageIntegrity: "sha512-T+EDqxKaa84+A3nfkIGPg6V6GTpHe8lCbeSGCMDELCbX3D9B+IzOW4+i9diM8sOx45HVUWwgrtdYBTQQz3cTkA==",
  platformPackageIdentity: "@opencode/cli-linux-x64",
  platformPackageVersion: "2.6.7",
  platformPackageIntegrity: "sha512-4pfpm0qmYurFPWJe30ev/hw6BTub0mgdLkBgqukTsQxwOh/DIF0erJsB0mSbT6VSMJS8i/ZyHlMOQVAvSfbvRA==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "arm64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.6.7",
  packageIntegrity: "sha512-T+EDqxKaa84+A3nfkIGPg6V6GTpHe8lCbeSGCMDELCbX3D9B+IzOW4+i9diM8sOx45HVUWwgrtdYBTQQz3cTkA==",
  platformPackageIdentity: "@opencode/cli-linux-arm64",
  platformPackageVersion: "2.6.7",
  platformPackageIntegrity: "sha512-AorHS/AjYMOe28JI/EWBVpNLf7eQSMpU8sGf8rK8SENixtiKGtYxPRGdwPvNUVtyf+5tuVgiwmmOiZdiS4K1Ug==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "x64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.6.7",
  packageIntegrity: "sha512-T+EDqxKaa84+A3nfkIGPg6V6GTpHe8lCbeSGCMDELCbX3D9B+IzOW4+i9diM8sOx45HVUWwgrtdYBTQQz3cTkA==",
  platformPackageIdentity: "@opencode/cli-darwin-x64",
  platformPackageVersion: "2.6.7",
  platformPackageIntegrity: "sha512-co0JHA+WZ+C+/0DY4kt15R5+IVCOPWLJZO/nlOef4NxoKC6w7q7Ljq9YykTpQfN2jcsNTLUaxjF1vs+i3+ZACg==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "arm64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.7.0",
  packageIntegrity: "sha512-tPsF4X3FBAcdcfKIanxLFDG8xv7N+zbMDErWo1/U+EqgKrwxbj5bF9km0MY4Rhe+RvUk26TBXRtGe/D4vq2AEA==",
  platformPackageIdentity: "@opencode/cli-darwin-arm64",
  platformPackageVersion: "2.7.0",
  platformPackageIntegrity: "sha512-KWjOvFcJLWEhCtnfD4IqbV2R7KuQiIw+4PY+MTz3itHddj9PuSQfuQpOLKbhCPf7N7IJnqr76wDFbjKC62B5kQ==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "x64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.7.0",
  packageIntegrity: "sha512-tPsF4X3FBAcdcfKIanxLFDG8xv7N+zbMDErWo1/U+EqgKrwxbj5bF9km0MY4Rhe+RvUk26TBXRtGe/D4vq2AEA==",
  platformPackageIdentity: "@opencode/cli-linux-x64",
  platformPackageVersion: "2.7.0",
  platformPackageIntegrity: "sha512-BHQKQLSCXRDZwDoc1A1UpOoV/G1bvv8K0RZC9pOqJHyQ6P+O2qnbSdr7UyVRCDfpTS8MO8+KgfdbZYcgvjscZA==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "linux",
  architecture: "arm64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.7.0",
  packageIntegrity: "sha512-tPsF4X3FBAcdcfKIanxLFDG8xv7N+zbMDErWo1/U+EqgKrwxbj5bF9km0MY4Rhe+RvUk26TBXRtGe/D4vq2AEA==",
  platformPackageIdentity: "@opencode/cli-linux-arm64",
  platformPackageVersion: "2.7.0",
  platformPackageIntegrity: "sha512-eBvKcAnEAWRGr+ZSanx7tPklWrtmvP5qjhWLMGrUeLm3uh11WUHJyjyXf7m2CU2VS4WwH9zIRpyzyU46khqnJw==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "opencode",
  distribution: "npm",
  displayName: "OpenCode",
  officialUrl: "https://opencode.ai",
  publisher: "Anomaly",
  registryUrl: "https://registry.npmjs.org",
  platform: "darwin",
  architecture: "x64",
  packageIdentity: "@opencode/cli",
  packageVersion: "2.7.0",
  packageIntegrity: "sha512-tPsF4X3FBAcdcfKIanxLFDG8xv7N+zbMDErWo1/U+EqgKrwxbj5bF9km0MY4Rhe+RvUk26TBXRtGe/D4vq2AEA==",
  platformPackageIdentity: "@opencode/cli-darwin-x64",
  platformPackageVersion: "2.7.0",
  platformPackageIntegrity: "sha512-Ueypqt2MwhgSEs3rgK8WEsTOqIHbGL/d38UpWhXnvDfTKZPkS2hGvHWLSfChYca8HGRDGt4Gz+6NZkz3aMCK0g==",
  platformExecutablePath: "bin/opencode",
  installer: "official_npm_package",
  detectionBinary: "opencode"
}, {
  agentId: "pi", displayName: "Pi", officialUrl: "https://github.com/badlogic/pi-mono", platform: "darwin", architecture: "arm64", detectionBinary: "pi",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://github.com/badlogic/pi-mono#installation", journey: "Pi's official installation journey", detection: "Connect re-runs Pi's version probe after the vendor journey."
}, {
  agentId: "hermes", displayName: "Hermes", officialUrl: "https://hermes-agent.nousresearch.com", platform: "darwin", architecture: "arm64", detectionBinary: "hermes",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://hermes-agent.nousresearch.com/docs/getting-started/quickstart", journey: "Hermes's official installation and entitlement journey", detection: "Connect re-runs Hermes's version probe after the vendor journey."
}, {
  agentId: "claude-code", displayName: "Claude Code", officialUrl: "https://docs.anthropic.com/en/docs/claude-code/overview", platform: "darwin", architecture: "arm64", detectionBinary: "claude",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://docs.anthropic.com/en/docs/claude-code/overview", journey: "Anthropic's official Claude Code installation and sign-in journey", detection: "Connect re-runs Claude Code's version probe after the vendor journey."
}, {
  agentId: "grok-build", displayName: "Grok Build", officialUrl: "https://github.com/xai-org/grok-build", platform: "darwin", architecture: "arm64", detectionBinary: "grok",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://github.com/xai-org/grok-build", journey: "xAI's official Grok Build installation and entitlement journey", detection: "Connect re-runs Grok Build's version probe after the vendor journey."
}, {
  agentId: "kilo-code", displayName: "Kilo Code", officialUrl: "https://kilo.ai", platform: "darwin", architecture: "arm64", detectionBinary: "kilo",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://kilo.ai/docs", journey: "Kilo's official installation and sign-in journey", detection: "Connect re-runs Kilo Code's version probe after the vendor journey."
}, {
  agentId: "cursor-cli", displayName: "Cursor CLI", officialUrl: "https://cursor.com", platform: "darwin", architecture: "arm64", detectionBinary: "cursor-agent",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://docs.cursor.com/en/cli/using", journey: "Cursor's official installation and sign-in journey", detection: "Connect re-runs Cursor CLI's version probe after the vendor journey."
}, {
  agentId: "droid", displayName: "Droid", officialUrl: "https://www.factory.ai", platform: "darwin", architecture: "arm64", detectionBinary: "droid",
  acquisition: "vendor_managed_acquisition", vendorJourneyUrl: "https://docs.factory.ai/harness", journey: "Factory's official Droid installation and entitlement journey", detection: "Connect re-runs Droid's version probe after the vendor journey."
}] satisfies AgentAcquisition[]).flatMap((record): AgentAcquisition[] => "acquisition" in record ? [record, { ...record, architecture: "x64" }] : [record]);

export const findAgentAcquisition = (agentId: string, platform = process.platform, architecture = process.arch): AgentAcquisition | undefined => {
  const matching = records.filter((record) => record.agentId === agentId && record.platform === platform && record.architecture === architecture);
  return matching.find((record) => "acquisition" in record) ?? matching.filter((record): record is ConnectManagedAgentAcquisition => "installer" in record).at(-1);
};
/** Where Connect can install this agent at all, whatever machine this is. */
export const acquisitionPlatforms = (agentId: string): readonly string[] => [...new Set(records.filter((record) => record.agentId === agentId && "installer" in record).map((record) => `${record.platform} ${record.architecture}`))];
/** The last admitted release is the target; older exact records remain receipt-verification data. */
export const findConnectManagedAgentAcquisition = (agentId: string, platform = process.platform, architecture = process.arch): ConnectManagedAgentAcquisition | undefined => records.filter((record): record is ConnectManagedAgentAcquisition => record.agentId === agentId && record.platform === platform && record.architecture === architecture && "installer" in record).at(-1);
export const findConnectManagedAgentAcquisitionRelease = (agentId: string, receipt: AgentAcquisitionReleaseReceipt, platform = process.platform, architecture = process.arch): ConnectManagedAgentAcquisition | undefined => records.find((record): record is ConnectManagedAgentAcquisition => {
  if (record.agentId !== agentId || record.platform !== platform || record.architecture !== architecture || !("installer" in record) || record.distribution !== receipt.distribution) return false;
  if (record.distribution === "npm" && receipt.distribution === "npm") return record.registryUrl === receipt.registryUrl && record.packageIdentity === receipt.packageIdentity && record.packageVersion === receipt.packageVersion && record.packageIntegrity === receipt.packageIntegrity && record.platformPackageIdentity === receipt.platformPackageIdentity && record.platformPackageVersion === receipt.platformPackageVersion && record.platformPackageIntegrity === receipt.platformPackageIntegrity;
  if (record.distribution === "archive" && receipt.distribution === "archive") return record.archiveUrl === receipt.archiveUrl && record.archiveVersion === receipt.archiveVersion && record.archiveSha256 === receipt.archiveSha256 && record.publisher === receipt.publisher && record.signingIdentity === receipt.signingIdentity && record.notarizationIdentity === receipt.notarizationIdentity && record.executableRelativePath === receipt.executableRelativePath;
  return false;
});
export const acquisitionRegistryDigest = (): string => createHash("sha256").update(JSON.stringify(records)).digest("hex");

export type AcquisitionResult =
  | { readonly status: "available"; readonly record: AgentAcquisition }
  | { readonly status: "unsupported"; readonly reason: "no_pinned_official_record" | "platform_not_supported" };

/** Admission is data-only; installation is intentionally not implied by lookup. */
export const prepareAgentAcquisition = (agentId: string): AcquisitionResult => {
  const record = findAgentAcquisition(agentId);
  if (record === undefined) return { status: "unsupported", reason: "no_pinned_official_record" };
  return record.platform === process.platform && record.architecture === process.arch
    ? { status: "available", record }
    : { status: "unsupported", reason: "platform_not_supported" };
};
