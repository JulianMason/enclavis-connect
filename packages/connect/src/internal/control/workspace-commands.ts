import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireArray, isWireNumber, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import type { WorkspaceOpenInput, Workspaces } from "../host/herdr-workspaces.js";
import { WORKSPACE_PANE_BOUND } from "../host/herdr-workspaces.js";
import type { CommandResponse } from "./connection-commands.js";

/** A typed workspace action and the owner route it runs on. */
export type WorkspaceActionV1 = { readonly kind: "workspaces"; readonly path: "/workspaces/list" | "/workspaces/open" | "/workspaces/rename" | "/workspaces/remove"; readonly input: WireObject };

const id = (value: WireValue | undefined): value is string => isWireText(value) && value.length > 0 && value.length <= 256;
const keys = (value: WireObject, allowed: readonly string[]): boolean => Object.keys(value).every((key) => allowed.includes(key));
const count = (value: WireValue | undefined): value is number => isWireNumber(value) && Number.isSafeInteger(value) && value >= 1 && value <= WORKSPACE_PANE_BOUND;

const openInput = (item: WireObject): WorkspaceOpenInput | undefined => {
  if (item.workspaceId !== undefined) {
    if (!keys(item, ["workspaceId", "ordinals"]) || !id(item.workspaceId)) return undefined;
    if (item.ordinals === undefined) return { kind: "resume", workspaceId: item.workspaceId };
    const ordinals = item.ordinals;
    if (!isWireArray(ordinals) || ordinals.length < 1 || ordinals.length > WORKSPACE_PANE_BOUND || !ordinals.every((ordinal) => isWireNumber(ordinal) && Number.isSafeInteger(ordinal) && ordinal >= 0 && ordinal < WORKSPACE_PANE_BOUND)) return undefined;
    return { kind: "resume", workspaceId: item.workspaceId, ordinals: ordinals as number[] };
  }
  if (!keys(item, ["folderHandle", "name", "harnesses"]) || !id(item.folderHandle) || (item.name !== undefined && !(isWireText(item.name) && item.name.length <= 512))) return undefined;
  const harnesses = item.harnesses;
  if (!isWireArray(harnesses) || harnesses.length < 1 || harnesses.length > WORKSPACE_PANE_BOUND) return undefined;
  const parsed = harnesses.map((entry) => isWireObject(entry) && keys(entry, ["agentId", "count"]) && id(entry.agentId) && count(entry.count) ? { agentId: entry.agentId, count: entry.count } : undefined);
  if (!parsed.every((entry) => entry !== undefined) || new Set(parsed.map((entry) => entry!.agentId)).size !== parsed.length) return undefined;
  return { kind: "new", folderHandle: item.folderHandle, ...(item.name === undefined ? {} : { name: item.name }), harnesses: parsed as { agentId: string; count: number }[] };
};

/** The workspace actions' input contracts. The owner checks the rest. */
export const parseWorkspaceAction = (actionId: string, operation: string, value: WireValue | undefined): WorkspaceActionV1 | undefined => {
  if (!isWireObject(value)) return undefined;
  if (actionId === "workspaces.list" && operation === "query" && keys(value, [])) return { kind: "workspaces", path: "/workspaces/list", input: {} };
  if (actionId === "workspaces.open" && operation === "commit" && openInput(value) !== undefined) return { kind: "workspaces", path: "/workspaces/open", input: value };
  if (actionId === "workspaces.rename" && operation === "commit" && keys(value, ["workspaceId", "name"]) && id(value.workspaceId) && isWireText(value.name) && value.name.length <= 512) return { kind: "workspaces", path: "/workspaces/rename", input: value };
  if (actionId === "workspaces.remove" && operation === "commit" && keys(value, ["workspaceId"]) && id(value.workspaceId)) return { kind: "workspaces", path: "/workspaces/remove", input: value };
  return undefined;
};

const answer = (value: unknown): CommandResponse => ({ status: 200, body: JSON.stringify(value) });
const invalid = (): CommandResponse => ({ status: 400, body: JSON.stringify({ error: "invalid_workspace_command" }) });

/** Runs a workspace route. Only the desktop window may open one: it chose the folder. */
export const handleWorkspaces = async (workspaces: Workspaces, path: string, raw: string, source: "desktop-window" | "desktop-browser"): Promise<CommandResponse> => {
  let value: WireValue | undefined;
  try { value = parseWireValue(JSON.parse(raw)); } catch { return invalid(); }
  if (!isWireObject(value)) return invalid();
  if (path === "/workspaces/list") return answer(await workspaces.list());
  if (path === "/workspaces/open") {
    if (source === "desktop-browser") return { status: 400, body: JSON.stringify({ error: "unsupported_host" }) };
    const input = openInput(value);
    return input === undefined ? invalid() : answer(await workspaces.open(input));
  }
  if (!id(value.workspaceId)) return invalid();
  if (path === "/workspaces/rename") {
    const listed = isWireText(value.name) ? await workspaces.rename(value.workspaceId, value.name) : undefined;
    return listed === undefined ? { status: 422, body: JSON.stringify({ error: "workspace_rename_refused", message: "Use a name of 1 to 120 characters for a saved workspace." }) } : answer(listed);
  }
  if (path === "/workspaces/remove") return answer(await workspaces.remove(value.workspaceId));
  return invalid();
};
