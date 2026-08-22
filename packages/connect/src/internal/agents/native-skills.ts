import { dirname, join } from "node:path";
import type { AgentInstallationV1 } from "./agent-adapter.js";

/** An exact, independently proved native Skills compatibility leaf. */
export interface NativeSkillsLeafV1 {
  readonly schema: "NativeSkillsLeafV1";
  readonly agentId: string;
  /** The version/range contract this leaf was built and tested against. */
  readonly binaryVersion: string;
  readonly discoveryRoot: string;
  readonly reload: "new_process" | "live";
  readonly invocation: "agent_prompt";
  readonly supportsManagedDirectory: true;
  readonly contributionKind: "skill" | "engine_extension";
  readonly targetRoot?: (packageId: string, contributionId: string) => string;
  projectionPath(packageId: string, contributionId: string): string;
}

/**
 * Codex CLI 0.145.0 discovers Skills from `$CODEX_HOME/skills/<skill>/SKILL.md`.
 * Discovery happens when a new process starts; a running process is not
 * mutated. This leaf is intentionally exact-version and remains unsupported
 * until a later Codex version receives its own live canary.
 */
export const createCodexNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "codex" || installation.binaryVersion !== "0.145.0" || !installation.supported) return undefined;
  const discoveryRoot = join(home, "skills");
  const safe = (value: string): string => {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)) throw new Error("native Skill projection identity is not path-safe");
    return value;
  };
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const,
    agentId: "codex" as const,
    binaryVersion: "0.145.0",
    discoveryRoot,
    reload: "new_process" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    contributionKind: "skill" as const,
    projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, safe(contributionId), "SKILL.md"),
  });
};

/**
 * Claude Code's personal Skills directory is `~/.claude/skills/<name>/SKILL.md`.
 * Claude Code 2.1.235 through (but excluding) 3.0.0 is the same version
 * contract already used by the Claude adapter; unknown and unsupported
 * installations remain ineligible. Claude watches this directory, so a
 * projection is visible to the current session after its documented live
 * reload (a newly-created top-level directory may require a new process).
 */
export const createClaudeNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "claude-code" || !installation.supported) return undefined;
  const version = installation.binaryVersion.split(".").map(Number);
  if (version.length !== 3 || version.some((part) => !Number.isInteger(part) || part < 0)) return undefined;
  const [major, minor, patch] = version;
  if (major !== 2 || minor < 1 || (minor === 1 && patch < 235)) return undefined;
  const safe = (value: string): string => {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)) throw new Error("native Skill projection identity is not path-safe");
    return value;
  };
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const,
    agentId: "claude-code",
    binaryVersion: installation.binaryVersion,
    discoveryRoot: join(home, "skills"),
    reload: "live" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    contributionKind: "skill" as const,
    projectionPath: (_packageId: string, contributionId: string): string => join(home, "skills", safe(contributionId), "SKILL.md"),
  });
};

/** Claude 2.1.238's skills-directory plugin agent leaf. Only markdown agents
 * plus the plugin manifest are projected; hooks, commands, MCP and executables
 * remain outside this certified surface. */
export const createClaudeNativeEngineExtensionLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "claude-code" || installation.binaryVersion !== "2.1.238" || !installation.supported) return undefined;
  const discoveryRoot = join(home, "skills");
  const safe = (value: string): string => {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)) throw new Error("native Claude plugin projection identity is not path-safe");
    return value;
  };
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const,
    agentId: "claude-code" as const,
    binaryVersion: "2.1.238",
    discoveryRoot,
    reload: "live" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    contributionKind: "engine_extension" as const,
    targetRoot: (_packageId: string, contributionId: string): string => join(discoveryRoot, safe(contributionId)),
    projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, safe(contributionId), "agents", "agent.md"),
  });
};

/**
 * Pi 0.80.3's global Skills loader reads the `skills` directory below its
 * agent directory. The adapter's `configPath` is the authority for that
 * directory (normally `<agentDir>/models.json`); never infer a second home
 * from `HOME` or fall back to the cross-agent `.agents` convention.
 *
 * Pi discovers Skills when a new process is created. This leaf therefore
 * advertises only the exact version exercised by the loader canary.
 */
export const createPiNativeSkillsLeaf = (installation: AgentInstallationV1): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "pi" || installation.binaryVersion !== "0.80.3" || !installation.supported) return undefined;
  const discoveryRoot = join(dirname(installation.configPath), "skills");
  const safe = (value: string): string => {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)) throw new Error("native Skill projection identity is not path-safe");
    return value;
  };
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const,
    agentId: "pi" as const,
    binaryVersion: "0.80.3",
    discoveryRoot,
    reload: "new_process" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    contributionKind: "skill" as const,
    projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, safe(contributionId), "SKILL.md"),
  });
};

/**
 * OpenCode 1.14.50's global loader scans `~/.config/opencode/skills/<name>/SKILL.md`.
 * Config is loaded at process start, so a fresh OpenCode process is the reload
 * boundary. The leaf is exact-version until another installed version gets its
 * own discovery canary.
 */
export const createOpenCodeNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "opencode" || installation.binaryVersion !== "1.14.50" || !installation.supported) return undefined;
  const discoveryRoot = join(home, "skills");
  const safe = (value: string): string => {
    if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)) throw new Error("native Skill projection identity is not path-safe");
    return value;
  };
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const,
    agentId: "opencode" as const,
    binaryVersion: "1.14.50",
    discoveryRoot,
    reload: "new_process" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    contributionKind: "skill" as const,
    projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, safe(contributionId), "SKILL.md"),
  });
};
