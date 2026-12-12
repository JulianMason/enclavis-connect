import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { isPortableSegment } from "../bounded-files.js";
import type { AgentInstallationV1 } from "./agent-adapter.js";
import { atLeast, versionOf } from "./adapters/agent-binary.js";

/** An exact, independently proved native Skills compatibility leaf. */
export interface NativeSkillsLeafV1 {
  readonly schema: "NativeSkillsLeafV1";
  readonly agentId: string;
  /** The version/range contract this leaf was built and tested against. */
  readonly binaryVersion: string;
  readonly discoveryRoot: string;
  /** Other Skill roots this harness version also reads, so a copy written there for another harness shows here too. */
  readonly alsoReads: readonly string[];
  /** Roots earlier Connect builds wrote for this harness. A stored copy there is still found, removed and inspected. */
  readonly legacyDiscoveryRoots?: readonly string[];
  readonly reload: "new_process" | "live";
  readonly invocation: "agent_prompt";
  readonly supportsManagedDirectory: true;
  readonly contributionKind: "skill" | "engine_extension";
  readonly targetRoot?: (packageId: string, contributionId: string) => string;
  projectionPath(packageId: string, contributionId: string): string;
}

/** The one native folder name grammar: lowercase, portable, no trailing dot. */
const nativeFolderName = /^[a-z0-9](?:[a-z0-9._-]{0,126}[a-z0-9_-])?$/;
export const safeSkillName = (value: string): string => {
  if (!nativeFolderName.test(value) || !isPortableSegment(value)) throw new Error("native Skill projection identity is not path-safe");
  return value;
};

/**
 * A Skill's folder carries the Skill's own name, as the Agent Skills format
 * asks, so a harness that lists Skills by folder shows that name. A Skill
 * contribution is always named `skill-<name>`; only the prefix comes off.
 */
const skillFolder = (contributionId: string): string => safeSkillName(contributionId.startsWith("skill-") ? contributionId.slice("skill-".length) : contributionId);

const nativeSkillLeaf = (agentId: string, binaryVersion: string, discoveryRoot: string, reload: "new_process" | "live", alsoReads: readonly string[] = [], legacyDiscoveryRoots?: readonly string[]): NativeSkillsLeafV1 => Object.freeze({
  schema: "NativeSkillsLeafV1" as const, agentId, binaryVersion, discoveryRoot, alsoReads: Object.freeze([...alsoReads]), reload,
  ...legacyDiscoveryRoots === undefined ? {} : { legacyDiscoveryRoots: Object.freeze([...legacyDiscoveryRoots]) },
  invocation: "agent_prompt" as const, supportsManagedDirectory: true as const, contributionKind: "skill" as const,
  projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, skillFolder(contributionId), "SKILL.md"),
});

/** The cross harness root several harnesses read. Connect never writes it, so a Skill on for one harness is not shown in another. */
const sharedAgentsSkills = (): string => join(homedir(), ".agents", "skills");

/** The Codex versions a fresh process was seen to read `$CODEX_HOME/skills` on. */
const codexSkillsFrom = [0, 145, 0] as const;
const codexSkillsBelow = [1, 0, 0] as const;

/**
 * Codex discovers Skills from `$CODEX_HOME/skills/<skill>/SKILL.md` when a new
 * process starts. A live canary showed it on 0.145.0, 0.153.3 and 0.166.0.
 * Codex 0.166.0 also reads `~/.agents/skills` (its app server `skills/list`
 * names both roots) and lists a Skill twice when both hold it. Only Codex
 * reads `$CODEX_HOME/skills`, so a Skill written there is Codex's alone.
 */
export const createCodexNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  const version = versionOf(installation.binaryVersion);
  if (installation.agentId !== "codex" || !installation.supported || version === undefined) return undefined;
  if (!atLeast(version, codexSkillsFrom) || atLeast(version, codexSkillsBelow)) return undefined;
  return nativeSkillLeaf("codex", installation.binaryVersion, join(home, "skills"), "new_process", [sharedAgentsSkills()]);
};

/**
 * Claude Code's personal Skills directory is `~/.claude/skills/<name>/SKILL.md`.
 * Claude Code 2.1.235 through (but excluding) 3.0.0 is the same version
 * contract already used by the Claude adapter; unknown and unsupported
 * installations remain ineligible. Claude watches this directory, so a
 * projection is visible to the current session after its documented live
 * reload (a newly-created top-level directory may require a new process).
 * Claude Code 2.1.283 reads no other personal root and lists a Skill by its
 * folder name. OpenCode also reads this root, which its leaf says.
 */
export const createClaudeNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "claude-code" || !installation.supported) return undefined;
  const version = installation.binaryVersion.split(".").map(Number);
  if (version.length !== 3 || version.some((part) => !Number.isInteger(part) || part < 0)) return undefined;
  const [major, minor, patch] = version;
  if (major !== 2 || minor < 1 || (minor === 1 && patch < 235)) return undefined;
  return nativeSkillLeaf("claude-code", installation.binaryVersion, join(home, "skills"), "live");
};

/** Claude 2.1.238's skills-directory plugin agent leaf. Only markdown agents
 * plus the plugin manifest are projected; hooks, commands, MCP and executables
 * remain outside this certified surface. */
export const createClaudeNativeEngineExtensionLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "claude-code" || installation.binaryVersion !== "2.1.238" || !installation.supported) return undefined;
  const discoveryRoot = join(home, "skills");
  return Object.freeze({
    schema: "NativeSkillsLeafV1" as const,
    agentId: "claude-code" as const,
    binaryVersion: "2.1.238",
    discoveryRoot,
    alsoReads: Object.freeze([]),
    reload: "live" as const,
    invocation: "agent_prompt" as const,
    supportsManagedDirectory: true as const,
    contributionKind: "engine_extension" as const,
    targetRoot: (_packageId: string, contributionId: string): string => join(discoveryRoot, safeSkillName(contributionId)),
    projectionPath: (_packageId: string, contributionId: string): string => join(discoveryRoot, safeSkillName(contributionId), "agents", "agent.md"),
  });
};

/**
 * Pi 0.80.3 reads `<agent dir>/skills` and the cross harness `~/.agents/skills`
 * (package-manager.js, user scope). The agent dir is the one holding Pi's
 * `models.json`: `~/.pi/agent` or `PI_CODING_AGENT_DIR`. Only Pi reads it, so
 * Connect writes there. Earlier builds wrote `~/.agents/skills`, which Codex
 * and OpenCode read too; a copy left there is still found and taken out.
 *
 * Pi discovers Skills when a new process is created. This leaf therefore
 * advertises only the exact version exercised by the loader canary.
 */
export const createPiNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  if (installation.agentId !== "pi" || installation.binaryVersion !== "0.80.3" || !installation.supported) return undefined;
  return nativeSkillLeaf("pi", "0.80.3", join(dirname(installation.configPath), "skills"), "new_process", [sharedAgentsSkills()], [join(home, ".agents", "skills")]);
};

/** The OpenCode versions whose Skill loader has the roots named below. */
const openCodeSkillsFrom = [1, 15, 0] as const;
const openCodeSkillsBelow = [2, 0, 0] as const;

/**
 * OpenCode reads Skills from `~/.claude/skills` and `~/.agents/skills`, then
 * from every config folder as `{skill,skills}/<name>/SKILL.md`, among them its
 * global `~/.config/opencode`. It keys Skills by their own name, so the same
 * Skill in two roots is one entry. Source: anomalyco/opencode
 * `packages/opencode/src/skill/index.ts`, the same at v1.15.0, v1.18.20 and
 * v1.18.30, and opencode.ai/docs/skills. Only OpenCode reads
 * `~/.config/opencode/skills`, so Connect writes there; a custom config file
 * elsewhere does not move that root, so such an install gets no copy. A fresh
 * OpenCode process is the reload boundary.
 */
export const createOpenCodeNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined => {
  const version = versionOf(installation.binaryVersion);
  if (installation.agentId !== "opencode" || !installation.supported || version === undefined) return undefined;
  if (!atLeast(version, openCodeSkillsFrom) || atLeast(version, openCodeSkillsBelow)) return undefined;
  const configDirectory = dirname(installation.configPath);
  if (resolve(configDirectory) !== resolve(home, ".config", "opencode")) return undefined;
  return nativeSkillLeaf("opencode", installation.binaryVersion, join(configDirectory, "skills"), "new_process", [join(home, ".claude", "skills"), sharedAgentsSkills()], [join(home, ".agents", "skills")]);
};

/** Hermes's documented personal directory is `~/.hermes/skills`; 0.11.0 is
 * the exact attachment line used by this adapter's certified leaf. */
export const createHermesNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "hermes" && installation.binaryVersion === "0.11.0" && installation.supported
    ? nativeSkillLeaf("hermes", "0.11.0", join(home, "skills"), "new_process") : undefined;

/** Grok Build 1.0.5 discovers `<GROK_HOME>/skills/<name>/SKILL.md`. */
export const createGrokNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "grok-build" && installation.binaryVersion === "1.0.5" && installation.supported
    ? nativeSkillLeaf("grok-build", "1.0.5", join(home, "skills"), "new_process") : undefined;

/** Kimi's user Skills root moves with KIMI_CODE_HOME. */
export const createKimiNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "kimi-code" && installation.binaryVersion === "0.40.1" && installation.supported
    ? nativeSkillLeaf("kimi-code", "0.40.1", join(home, "skills"), "new_process") : undefined;

/** Kilo 7.4.23 uses the profile-local `~/.kilo/skills` root. */
export const createKiloNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "kilo-code" && installation.binaryVersion === "7.4.23" && installation.supported
    ? nativeSkillLeaf("kilo-code", "7.4.23", join(home, "skills"), "new_process") : undefined;

/** Droid 0.174.0 discovers personal Skills from `~/.factory/skills`. */
export const createDroidNativeSkillsLeaf = (installation: AgentInstallationV1, home: string): NativeSkillsLeafV1 | undefined =>
  installation.agentId === "droid" && installation.binaryVersion === "0.174.0" && installation.supported
    ? nativeSkillLeaf("droid", "0.174.0", join(home, "skills"), "new_process") : undefined;

/** Every harness Connect writes Skills for, in the order a Package picks its first target. */
export const nativeSkillsLeaves = [
  { agentId: "codex", leaf: createCodexNativeSkillsLeaf },
  { agentId: "claude-code", leaf: createClaudeNativeSkillsLeaf },
  { agentId: "pi", leaf: createPiNativeSkillsLeaf },
  { agentId: "opencode", leaf: createOpenCodeNativeSkillsLeaf },
  { agentId: "hermes", leaf: createHermesNativeSkillsLeaf },
  { agentId: "grok-build", leaf: createGrokNativeSkillsLeaf },
  { agentId: "kimi-code", leaf: createKimiNativeSkillsLeaf },
  { agentId: "kilo-code", leaf: createKiloNativeSkillsLeaf },
  { agentId: "droid", leaf: createDroidNativeSkillsLeaf },
] as const;
