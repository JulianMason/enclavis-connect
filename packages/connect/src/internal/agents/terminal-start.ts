import { mkdir } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { AgentTerminalStartV1 } from "../../contracts/workbench-types.js";
import { openTerminalRunning } from "../host/herdr-server.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { agentDisplayName } from "./agent-adapter.js";
import { packagedHelperCommand, shellArg } from "./attachment-credentials.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

const refused = (reason: string, cause: string, fix: string): AgentTerminalStartV1 => ({ schema: "AgentTerminalStartV1", status: "refused", reason, cause, fix });

/**
 * Starts `connectd run <harness>` in a Terminal window of its own. That
 * command holds the harness's Connect pass and gives it back when the harness
 * ends, so nothing holds the pass after the window closes. The launcher file
 * names only paths, never the pass.
 */
export const startInTerminal = async (agentId: string, attached: boolean): Promise<AgentTerminalStartV1> => {
  const name = agentDisplayName(agentId);
  if (name === undefined) return refused("unknown_agent", "Connect does not know that harness.", "Pick a harness from the list in Connect.");
  if (!attached) return refused("not_attached", `${name} is not attached to Connect.`, `Attach ${name} in Connect first. Then start it in Terminal.`);
  if (process.platform !== "darwin") return refused("terminal_failed", `Connect opens a Terminal window only on a Mac.`, `Open your own terminal and type enclavis-connect run "${name}".`);
  const sidecar = packagedHelperCommand();
  if (sidecar === undefined) return refused("not_installed", `This copy of Connect is not installed, so it cannot start ${name} in Terminal.`, `Install Connect. Or open Terminal and type enclavis-connect run "${name}".`);
  const folder = join(dataDirectory(), "agents", "terminal-start");
  const launcher = join(folder, agentId);
  const settings = { HOME: homedir(), ENCLAVIS_CONNECT_DATA_DIR: connectEnvironment.dataDirectory(), ENCLAVIS_CONNECT_SOCKET: process.env.ENCLAVIS_CONNECT_SOCKET };
  const lines = ["#!/bin/sh", ...Object.entries(settings).flatMap(([key, value]) => value === undefined ? [] : [`export ${key}=${shellArg(value)}`]), `exec ${shellArg(sidecar)} run ${shellArg(agentId)}`, ""];
  try {
    await mkdir(folder, { recursive: true, mode: 0o700 });
    writePrivateFile(folder, agentId, lines.join("\n"), 0o700);
  } catch { return refused("launcher_unwritable", `Connect could not prepare the Terminal window for ${name}.`, "Try again. If it happens again, open the log."); }
  const window = await openTerminalRunning(launcher);
  if (window.opened === "unconfirmed") return refused("terminal_unconfirmed", `Connect asked Terminal to start ${name}, but could not see its window open.`, `Look for a Terminal window running ${name} first. If there is none, start it again.`);
  if (!window.opened) return refused("terminal_failed", `Terminal did not open for ${name}.`, `Try again. Or open Terminal and type enclavis-connect run "${name}".`);
  return { schema: "AgentTerminalStartV1", status: "opened", ...(window.terminalPid === undefined ? {} : { terminalPid: window.terminalPid }) };
};
