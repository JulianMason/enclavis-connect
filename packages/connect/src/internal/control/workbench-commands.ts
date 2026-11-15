import type { HerdrHost } from "../host/herdr-host.js";
import { isWireText, parseWireObject } from "../agents/wire-value.js";
import type { CommandResponse } from "./connection-commands.js";

export const handleWorkbenchOpen = async (herdr: HerdrHost, raw: string): Promise<CommandResponse> => {
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_workbench_command" }) }; }
  const value = parseWireObject(input);
  if (value === undefined || !isWireText(value.folderHandle) || !isWireText(value.agentKind) || value.folderHandle.length === 0 || value.agentKind.length === 0) return { status: 400, body: JSON.stringify({ error: "invalid_workbench_command" }) };
  const result = await herdr.openAgentPane({ folderHandle: value.folderHandle, agentKind: value.agentKind });
  return { status: 200, body: JSON.stringify({ schema: "WorkbenchOpenResultV1", ...result }) };
};
export const handleWorkbenchFolder = async (herdr: HerdrHost, raw: string): Promise<CommandResponse> => {
  let input: unknown;
  try { input = JSON.parse(raw); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_workbench_folder" }) }; }
  const value = parseWireObject(input);
  if (value === undefined || !isWireText(value.folderPath) || value.folderPath.length === 0) return { status: 400, body: JSON.stringify({ error: "invalid_workbench_folder" }) };
  const result = await herdr.issueFolderHandle(value.folderPath);
  return { status: 200, body: JSON.stringify(result) };
};
export const handleWorkbenchUpdatePrepare = async (herdr: HerdrHost, session: string | undefined): Promise<CommandResponse> => ({ status: 200, body: JSON.stringify(await herdr.prepareUpdate(session)) });
export const handleWorkbenchUpdateApply = async (herdr: HerdrHost, raw: string): Promise<CommandResponse> => {
  let value: unknown; try { value = JSON.parse(raw); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_owner_confirmation" }) }; }
  const wire = parseWireObject(value);
  if (wire === undefined || !isWireText(wire.planId) || !isWireText(wire.planDigest) || (wire.decision !== "approve" && wire.decision !== "deny")) return { status: 400, body: JSON.stringify({ error: "invalid_owner_confirmation" }) };
  return { status: 200, body: JSON.stringify(await herdr.applyUpdate(wire.planId, { planId: wire.planId, planDigest: wire.planDigest, decision: wire.decision })) };
};
