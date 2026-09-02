import type { HerdrHost } from "../host/herdr-host.js";
import { isAbsolute } from "node:path";
import type { CommandResponse } from "./connection-commands.js";

type JsonValue = string | number | boolean | null | readonly JsonValue[] | JsonObject;
interface JsonObject { readonly [key: string]: JsonValue | undefined }
// SAFETY: the object tag is checked before the JSON value crosses this decoder boundary.
const object = (value: JsonValue): JsonObject | undefined => Object.prototype.toString.call(value) === "[object Object]" ? value as JsonObject : undefined;
const text = (value: JsonValue | undefined): string | undefined => {
  if (Object.prototype.toString.call(value) !== "[object String]") return undefined;
  const decoded = String(value);
  return decoded.length > 0 ? decoded : undefined;
};
const closed = (value: JsonObject, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const json = (status: number, value: JsonObject): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const unsupported = (): CommandResponse => json(200, { schema: "WorkbenchOpenResultV1", status: "unsupported", reason: "unsupported_host" });
const parse = (raw: string): JsonObject | undefined => {
  try {
    // SAFETY: JSON.parse produces only the closed JsonValue grammar above.
    const value = JSON.parse(raw) as JsonValue;
    return object(value);
  } catch {
    return undefined;
  }
};

/** The browser may observe Workbench but cannot ask a native host to choose a folder. */
export const handleWorkbenchOpen = async (herdr: HerdrHost | undefined, raw: string, source: "desktop-window" | "desktop-browser"): Promise<CommandResponse> => {
  if (source !== "desktop-window") return unsupported();
  if (herdr === undefined) return json(503, { error: "herdr_unavailable" });
  const value = parse(raw);
  const agentId = text(value?.agentId);
  const handle = text(value?.handle);
  if (value === undefined || !closed(value, ["agentId", "handle"]) || agentId === undefined || handle === undefined) return json(400, { error: "invalid_workbench_open" });
  const outcome = await herdr.openAgentPane({ agentKind: agentId, folderHandle: handle });
  return json(200, { schema: "WorkbenchOpenResultV1", ...outcome });
};

export const handleWorkbenchFolder = async (herdr: HerdrHost | undefined, raw: string, source: "desktop-window" | "desktop-browser"): Promise<CommandResponse> => {
  if (source !== "desktop-window") return unsupported();
  if (herdr === undefined) return json(503, { error: "herdr_unavailable" });
  const value = parse(raw);
  const path = text(value?.path);
  if (value === undefined || !closed(value, ["path"]) || path === undefined || !isAbsolute(path)) return json(400, { error: "invalid_workbench_folder" });
  const handle = await herdr.issueFolderHandle(path);
  return handle.status !== "issued" ? json(200, { schema: "WorkbenchFolderHandleV1", status: "unavailable", reason: handle.reason }) : json(200, { schema: "WorkbenchFolderHandleV1", status: "ready", handle: handle.folderHandle });
};
