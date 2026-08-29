import { issueWorkbenchFolder, type HerdrHost } from "../host/herdr-host.js";
import { isAbsolute } from "node:path";
import type { CommandResponse } from "./connection-commands.js";

type JsonObject = Record<string, unknown>;
const object = (value: unknown): value is JsonObject => value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const closed = (value: JsonObject, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const json = (status: number, value: JsonObject): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const unsupported = (): CommandResponse => json(200, { schema: "WorkbenchOpenResultV1", status: "unsupported", reason: "unsupported_host" });
const parse = (raw: string): JsonObject | undefined => {
  try {
    const value: unknown = JSON.parse(raw);
    return object(value) ? value : undefined;
  } catch {
    return undefined;
  }
};

/** The browser may observe Workbench but cannot ask a native host to choose a folder. */
export const handleWorkbenchOpen = async (herdr: HerdrHost | undefined, raw: string, source: "desktop-window" | "desktop-browser"): Promise<CommandResponse> => {
  if (source !== "desktop-window") return unsupported();
  if (herdr === undefined) return json(503, { error: "herdr_unavailable" });
  const value = parse(raw);
  if (value === undefined || !closed(value, ["agentId", "handle"]) || !text(value.agentId) || !text(value.handle)) return json(400, { error: "invalid_workbench_open" });
  const outcome = await herdr.openAgentPane(value.agentId, { handle: value.handle });
  return json(200, { schema: "WorkbenchOpenResultV1", ...outcome });
};

export const handleWorkbenchFolder = async (herdr: HerdrHost | undefined, raw: string, source: "desktop-window" | "desktop-browser"): Promise<CommandResponse> => {
  if (source !== "desktop-window") return unsupported();
  if (herdr === undefined) return json(503, { error: "herdr_unavailable" });
  const value = parse(raw);
  if (value === undefined || !closed(value, ["path"]) || !text(value.path) || !isAbsolute(value.path)) return json(400, { error: "invalid_workbench_folder" });
  const handle = await issueWorkbenchFolder(herdr, value.path);
  return handle === undefined ? json(200, { schema: "WorkbenchFolderHandleV1", status: "unavailable", reason: "folder_missing_or_replaced" }) : json(200, { schema: "WorkbenchFolderHandleV1", status: "ready", handle: handle.handle });
};

export const handleWorkbenchIdentity = async (herdr: HerdrHost | undefined, raw: string, source: "desktop-window" | "desktop-browser"): Promise<CommandResponse> => {
  if (source !== "desktop-window") return unsupported();
  if (herdr === undefined) return json(503, { error: "herdr_unavailable" });
  const value = parse(raw);
  if (value === undefined || !closed(value, ["operationId", "status", "reason"]) || !text(value.operationId) || value.status !== "unavailable" || value.reason !== "executable_identity_unavailable") return json(400, { error: "invalid_workbench_identity" });
  const outcome = await herdr.settleWorkbench(value.operationId, { status: "unavailable", reason: "executable_identity_unavailable" });
  return json(200, { schema: "WorkbenchOpenResultV1", ...outcome });
};
