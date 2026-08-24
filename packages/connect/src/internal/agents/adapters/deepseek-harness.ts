import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentInstallationV1, CanaryKindV1, CanaryReportV1, CanaryRequestV1, ManagedRemovalOptionsV1, ManagedRemovalV1 } from "../agent-adapter.js";
import { ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { readOwnedFile } from "./owned-file.js";

const agentId = "deepseek-harness";
const displayName = "DeepSeek Harness";

/**
 * DeepSeek Harness composes profiles from Cordis patch layers. Its reference
 * MCP bridge is a plugin entry in `cordis.patch.yml`, not a user-owned JSON
 * server document, and it has no documented external model-provider file.
 * Connect therefore records the binary when present but refuses to claim an
 * attachment until a supported provider surface is certified.
 */
export interface DeepSeekHarnessAdapterOptions {
  readonly searchPath?: string;
  readonly home?: string;
}

export const createDeepSeekHarnessAdapter = (options: DeepSeekHarnessAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const configPath = join(home, "cordis.patch.yml");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("dsh", searchPath);
    if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    return {
      agentId,
      displayName,
      binaryPath,
      binaryVersion: version?.join(".") ?? "unknown",
      configPath,
      // The binary is known, but there is no certified model or MCP write
      // surface that Connect can own without importing a Harness plugin.
      supported: false,
    };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const unsupported = (): undefined => undefined;
  const noManagedRemoval = (_installation: AgentInstallationV1, _source: string | undefined, _options: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => undefined;
  const noWrite = async (): Promise<void> => { throw new Error("DeepSeek Harness has no certified Connect-owned model or MCP configuration surface"); };
  const noCanary = async (_request: CanaryRequestV1, _kind: CanaryKindV1): Promise<CanaryReportV1> => ({ ran: false, detail: "DeepSeek Harness has no certified Connect-owned model or MCP configuration surface" });
  return {
    agentId,
    displayName,
    capabilities: { model: false, tools: false },
    detect,
    readSource,
    compileManagedFragment: unsupported,
    removeManagedFragment: noManagedRemoval,
    holdsOwnFragment: () => false,
    holdsOwnBody: () => false,
    applyManagedFragment: noWrite,
    holdsConnect: () => false,
    runCanary: noCanary,
  };
};
