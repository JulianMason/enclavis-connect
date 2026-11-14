import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentAdapter, AgentInstallationV1, CanaryKindV1, CanaryReportV1, CanaryRequestV1, ManagedRemovalOptionsV1, ManagedRemovalV1 } from "../agent-adapter.js";
import { ask, onPath, probeEnvironment, versionOf } from "./agent-binary.js";
import { readOwnedFile } from "./owned-file.js";
const agentId = "deepseek-harness";
const displayName = "DeepSeek Harness";
export interface DeepSeekHarnessAdapterOptions { readonly searchPath?: string; readonly home?: string; }
export const createDeepSeekHarnessAdapter = (options: DeepSeekHarnessAdapterOptions = {}): AgentAdapter => {
  const searchPath = options.searchPath ?? process.env.PATH ?? "";
  const home = options.home ?? process.env.DSH_HOME ?? join(homedir(), ".dsh");
  const configPath = join(home, "cordis.patch.yml");
  const detect = async (): Promise<AgentInstallationV1 | undefined> => {
    const binaryPath = onPath("dsh", searchPath);
    if (binaryPath === undefined) return undefined;
    const printed = await ask(binaryPath, ["--version"], 10_000, probeEnvironment());
    const version = printed === undefined ? undefined : versionOf(printed);
    return { agentId, displayName, binaryPath, binaryVersion: version?.join(".") ?? "unknown", configPath, supported: false };
  };
  const readSource = async (installation: AgentInstallationV1): Promise<string | undefined> => readOwnedFile(installation.configPath);
  const unsupported = (): undefined => undefined;
  const noManagedRemoval = (_installation: AgentInstallationV1, _source: string | undefined, _options: ManagedRemovalOptionsV1): ManagedRemovalV1 | undefined => undefined;
  const noWrite = async (): Promise<void> => { throw new Error("DeepSeek Harness has no certified Connect-owned model or MCP configuration surface"); };
  const noCanary = async (_request: CanaryRequestV1, _kind: CanaryKindV1): Promise<CanaryReportV1> => ({ ran: false, detail: "DeepSeek Harness has no certified Connect-owned model or MCP configuration surface" });
  return { agentId, displayName, capabilities: { model: false, tools: false }, pane: { opens: false, reason: "harness_unsupported", cause: "Connect cannot attach DeepSeek Harness yet.", fix: "Open another harness in the pane." }, detect, readSource, compileManagedFragment: unsupported, removeManagedFragment: noManagedRemoval, holdsOwnFragment: () => false, holdsOwnBody: () => false, applyManagedFragment: noWrite, holdsConnect: () => false, runCanary: noCanary };
};
