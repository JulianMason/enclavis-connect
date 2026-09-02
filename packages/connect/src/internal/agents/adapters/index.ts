import type { AgentAdapter } from "../agent-adapter.js";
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
import { createDeepSeekHarnessAdapter } from "./deepseek-harness.js";
import { createCursorAdapter } from "./cursor.js";
import { join } from "node:path";
import { findAgentAcquisition } from "../../../agent-access/acquisition-registry.js";

export interface AgentAdapterOptions { readonly acquisitionRoot?: string }

/**
 * Every agent Connect knows how to attach.
 *
 * An agent absent from this list is not an agent Connect refuses. It is one
 * Connect has never run, and it stays out until it has been.
 */
export const createAgentAdapters = (options: AgentAdapterOptions = {}): readonly AgentAdapter[] => {
  const codex = findAgentAcquisition("codex");
  const acquiredCodexPath = options.acquisitionRoot !== undefined && codex !== undefined
    ? join(options.acquisitionRoot, codex.agentId, codex.packageVersion, "platform", "package", "vendor", "aarch64-apple-darwin", "bin")
    : undefined;
  const searchPath = [acquiredCodexPath, process.env.PATH].filter((value): value is string => value !== undefined).join(":" );
  return [createCodexAdapter({ searchPath }), createClaudeAdapter(), createPiAdapter(), createOpenCodeAdapter(), createHermesAdapter(), createOpenClawAdapter(), createGrokAdapter(), createKimiAdapter(), createKiloAdapter(), createDroidAdapter(), createDeepSeekHarnessAdapter(), createCursorAdapter()];
};
