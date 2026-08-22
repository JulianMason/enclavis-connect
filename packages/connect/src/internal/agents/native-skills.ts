import { join } from "node:path";
import type { AgentInstallationV1 } from "./agent-adapter.js";

/** An exact, independently proved native Skills compatibility leaf. */
export interface NativeSkillsLeafV1 {
  readonly schema: "NativeSkillsLeafV1";
  readonly agentId: "codex";
  readonly binaryVersion: "0.145.0";
  readonly discoveryRoot: string;
  readonly reload: "new_process";
  readonly invocation: "agent_prompt";
  readonly supportsManagedDirectory: true;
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
    binaryVersion: "0.145.0" as const,
    discoveryRoot,
    reload: "new_process" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    projectionPath: (packageId: string, contributionId: string): string => join(discoveryRoot, safe(packageId), safe(contributionId), "SKILL.md"),
  });
};
