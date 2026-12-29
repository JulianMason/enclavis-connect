import { agentDisplayName, type AgentAdapter } from "../agent-adapter.js";
import { createClaudeAdapter } from "./claude.js";
import { createCodexAdapter } from "./codex.js";
import { createOpenCodeAdapter } from "./opencode.js";
import { createPiAdapter } from "./pi.js";
import { createHermesAdapter } from "./hermes.js";
import { createOpenClawAdapter } from "./openclaw.js";
import { createGrokAdapter } from "./grok.js";
import { createKimiAdapter } from "./kimi.js";
import { createKiloAdapter } from "./kilo.js";
import { createDroidAdapter } from "./droid.js";
import { createCursorAdapter } from "./cursor.js";
import { createDeepSeekHarnessAdapter } from "./deepseek-harness.js";

export interface AgentAdapterOptions { readonly acquiredCodexBinDirectory?: () => string | undefined; readonly acquiredKimiBinDirectory?: () => string | undefined; readonly acquiredOpenCodeBinDirectory?: () => string | undefined }

/**
 * Every agent Connect knows how to attach.
 *
 * An agent absent from this list is not an agent Connect refuses. It is one
 * Connect has never run, and it stays out until it has been.
 */
export const createAgentAdapters = (options: AgentAdapterOptions = {}): readonly AgentAdapter[] => {
  return [createCodexAdapter({ acquiredSearchPath: options.acquiredCodexBinDirectory }), createClaudeAdapter(), createPiAdapter(), createOpenCodeAdapter({ acquiredSearchPath: options.acquiredOpenCodeBinDirectory }), createHermesAdapter(), createOpenClawAdapter(), createGrokAdapter(), createKimiAdapter({ acquiredSearchPath: options.acquiredKimiBinDirectory }), createKiloAdapter(), createDroidAdapter(), createDeepSeekHarnessAdapter(), createCursorAdapter()].map((adapter) => ({ ...adapter, displayName: agentDisplayName(adapter.agentId) ?? adapter.displayName }));
};
