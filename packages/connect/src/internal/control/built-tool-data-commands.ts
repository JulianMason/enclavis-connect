import type { DatabaseSync } from "node:sqlite";
import { clearToolData, exportToolData, readToolData } from "../persistence/built-tool-data.js";
import { listBuiltTools } from "../persistence/built-tool-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { TRUST, trustAmount } from "../trust/trust-settings.js";
import type { CommandResponse } from "./connection-commands.js";

/** The most a tool may keep, in bytes, set on the Trust page for the harness that proposed it. */
export const dataLimitOf = (database: DatabaseSync, name: string): number | undefined => {
  const versions = listBuiltTools(database).filter((tool) => tool.name === name);
  const tool = versions.find((item) => item.status === "live") ?? versions[0];
  return tool === undefined ? undefined : (trustAmount(database, "data_size", { agentId: tool.proposerAgent }) ?? TRUST.data_size.value) * 1024 * 1024;
};

const refused = (message: string): CommandResponse => ({ status: 409, body: JSON.stringify({ error: "built_tool_data_refused", message }) });
const said = (error: unknown): string => error instanceof Error && error.name === "ConnectRefusal" ? error.message : "Connect could not read this tool's data.";

/** What a tool keeps, for its Data tab, and the person's Export and Clear. */
export const handleToolData = (path: string, raw: string, database: DatabaseSync): CommandResponse => {
  const asked = JSON.parse(raw) as { readonly name: string; readonly table?: string; readonly change?: string };
  const limit = typeof asked.name === "string" ? dataLimitOf(database, asked.name) : undefined;
  if (limit === undefined) return refused("No built tool has this name.");
  try {
    if (path === "/built-tools/data") return { status: 200, body: JSON.stringify(readToolData(asked.name, limit, asked.table)) };
    if (asked.change === "export") return { status: 200, body: JSON.stringify({ schema: "BuiltToolDataChangedV1", change: "export", file: exportToolData(asked.name) }) };
    if (asked.change === "clear") { const cleared = clearToolData(asked.name); projectionChanged(database); return { status: 200, body: JSON.stringify({ schema: "BuiltToolDataChangedV1", change: "clear", cleared }) }; }
    return refused("Choose Export or Clear.");
  } catch (error) { return refused(said(error)); }
};
