import { join } from "node:path";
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

const safeSkillName = (value: string): string => {
  if (!/^[a-z0-9][a-z0-9._-]{0,127}$/.test(value)) throw new Error("native Skill projection identity is not path-safe");
  return value;
};

const nativeSkillLeaf = (agentId: string, binaryVersion: string, home: string, reload: "new_process" | "live"): NativeSkillsLeafV1 => {
  const discoveryRoot = join(home, "skills");
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const, agentId, binaryVersion, discoveryRoot, reload,
    invocation: "agent_prompt" as const, supportsManagedDirectory: true as const, contributionKind: "skill" as const,
    projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, safeSkillName(contributionId), "SKILL.md"),
  });
};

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
 * Pi 0.80.3 natively reads the cross-agent `~/.agents/skills` directory. That
 * documented compatibility path is also native to OpenCode, so the pair can
 * share one exact managed projection without a second Skill runtime.
 *
 * Pi discovers Skills when a new process is created. This leaf therefore
 * advertises only the exact version exercised by the loader canary.
 */
export const createPiNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "pi" || installation.binaryVersion !== "0.80.3" || !installation.supported) return undefined;
  const discoveryRoot = join(home, ".agents", "skills");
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
 * OpenCode 1.14.50 natively scans `~/.agents/skills/<name>/SKILL.md` as a
 * global compatibility source. Config is loaded at process start, so a fresh
 * OpenCode process is the reload boundary. The leaf is exact-version until
 * another installed version gets its own discovery canary.
 */
export const createOpenCodeNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "opencode" || installation.binaryVersion !== "1.14.50" || !installation.supported) return undefined;
  const discoveryRoot = join(home, ".agents", "skills");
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

/** Hermes's documented personal directory is `~/.hermes/skills`; 0.11.0 is
 * the exact attachment line used by this adapter's certified leaf. */
export const createHermesNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "hermes" && installation.binaryVersion === "0.11.0" && installation.supported
    ? nativeSkillLeaf("hermes", "0.11.0", home, "new_process") : undefined;

/** Grok Build 1.0.5 discovers `<GROK_HOME>/skills/<name>/SKILL.md`. */
export const createGrokNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "grok-build" && installation.binaryVersion === "1.0.5" && installation.supported
    ? nativeSkillLeaf("grok-build", "1.0.5", home, "new_process") : undefined;

/** Kimi's user Skills root moves with KIMI_CODE_HOME. */
export const createKimiNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "kimi-code" && installation.binaryVersion === "0.40.1" && installation.supported
    ? nativeSkillLeaf("kimi-code", "0.40.1", home, "new_process") : undefined;

/** Kilo 7.4.23 uses the profile-local `~/.kilo/skills` root. */
export const createKiloNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "kilo-code" && installation.binaryVersion === "7.4.23" && installation.supported
    ? nativeSkillLeaf("kilo-code", "7.4.23", home, "new_process") : undefined;

/** Droid 0.174.0 discovers personal Skills from `~/.factory/skills`. */
export const createDroidNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "droid" && installation.binaryVersion === "0.174.0" && installation.supported
    ? nativeSkillLeaf("droid", "0.174.0", home, "new_process") : undefined;
