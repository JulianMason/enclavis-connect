/*
 * What the window says a tab's ask will do. The words come from the plan Connect prepared and sent
 * back to that tab, or from the import list Connect read from the harnesses, and from Connect's own
 * records. Nothing the tab sends with its ask reaches them, and each name is cut to one short line.
 */
import type { DatabaseSync } from "node:sqlite";
import { commandLine } from "../../contracts/agent-imports.js";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { externalMcpAgentId, externalMcpDisplayName } from "../agents/external-mcp-client.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";

type Json = Readonly<Record<string, unknown>>;
const object = (value: unknown): Json => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {};
const name = (value: unknown): string | undefined => typeof value === "string" && value.trim() !== "" ? value.replace(/\s+/g, " ").trim().slice(0, 80) : undefined;
const host = (value: unknown): string | undefined => { try { return new URL(String(value)).host || undefined; } catch { return undefined; } };
const at = (value: unknown): string => { const found = host(value); return found === undefined ? "" : ` (${found})`; };

const harness = (database: DatabaseSync, agentId: unknown): string => typeof agentId !== "string" ? "a harness"
  : agentId === externalMcpAgentId ? externalMcpDisplayName : agentDisplayName(agentId) ?? name(signedInAppName(database, agentId)) ?? "a harness";

const connection = (database: DatabaseSync, connectionId: unknown): string => {
  const model = database.prepare("SELECT label, provider, endpoint FROM model_connections WHERE connection_id = ?").get(String(connectionId)) as Json | undefined;
  if (model !== undefined) return `${name(model.label) ?? name(model.provider) ?? "a model source"}${at(model.endpoint)}`;
  const tool = database.prepare("SELECT label, source FROM tool_connections WHERE connection_id = ?").get(String(connectionId)) as Json | undefined;
  return tool === undefined ? "a connection" : `${name(tool.label) ?? "a tool source"}${at(tool.source)}`;
};

const connectionWords = (database: DatabaseSync, command: Json): string[] => {
  const which = (): string => connection(database, command.connectionId);
  switch (command.kind) {
    case "add_model": return [`Add the model source ${name(command.provider) ?? "with no name"}${at(command.endpoint)}`];
    case "add_tool_source": return [host(command.source) === undefined ? `Add a tool source that runs ${name(command.source) ?? "a program"} on this Mac` : `Add the tool source ${host(command.source)}`];
    case "add_agentcard": return ["Add an AgentCard account"];
    case "reauthorize": return [`Sign in to ${which()} again`];
    case "enable": return [`Turn on ${which()}`];
    case "edit_connection": {
      const lines = [
        ...command.address === undefined ? [] : [`Move ${which()} to ${host(command.address) ?? name(command.address)}`],
        ...command.credential === undefined ? [] : [`Give ${which()} a new key`],
        ...typeof command.proxy !== "string" ? [] : [command.proxy === "direct" ? `Send ${which()} past your proxy` : `Send ${which()} through the proxy ${host(command.proxy) ?? "you typed"}`],
        ...typeof command.server !== "string" ? [] : [`Point ${which()} at ${host(command.server) ?? name(command.server)}`],
        ...command.rules === undefined || command.rules === null ? [] : [`Change the rules for ${which()}`],
      ];
      return lines.length > 0 ? lines : [`Change ${which()}`];
    }
    default: return [];
  }
};

const agentWords = (database: DatabaseSync, plan: Json, command: Json): string[] => {
  const who = harness(database, command.agentId);
  const first = { attach: `Attach ${who}`, attach_model: `Let ${who} use your models in Connect`, acquire: `Install ${who}`, update: `Update ${who}`, repair: command.newPass === true ? `Give ${who} a new pass` : `Repair ${who}` }[String(command.kind)];
  const skills = Array.isArray(plan.skillsToAdd) ? plan.skillsToAdd.map((skill) => `Add the Skill ${name(object(skill).label) ?? "with no name"} to ${who}`) : [];
  return first === undefined ? [] : [first, ...skills];
};

const packageWords = (plan: Json, command: Json): string[] => {
  const manifest = object(plan.manifest);
  const source = object(manifest.source);
  const label = name(manifest.label) ?? name(command.label) ?? "with no name";
  const from = source.kind === "integrations_surface" ? ` from ${name(source.domain)}` : source.kind === "skill_library" && source.origin !== "own" ? at(source.locator) : "";
  const notes = Array.isArray(plan.notes) ? plan.notes.flatMap((note) => name(note) ?? []) : [];
  return [command.kind === "install" ? `Add the Package ${label}${from}` : `Change the Package ${label}`, ...notes];
};

/** The lines for a ready plan Connect prepared, or none when Connect cannot name the change. */
export const planWords = (database: DatabaseSync, plan: Json): string[] => {
  const command = object(plan.command);
  switch (plan.schema) {
    case "ConnectionPlanV1": return connectionWords(database, command);
    case "AgentPlanV1": return agentWords(database, plan, command);
    case "PackagePlanV1": return packageWords(plan, command);
    case "ToolkitPlanV1": return command.kind === "create" ? [`Make the Toolkit ${name(command.label) ?? "with no name"}`] : command.kind === "update" ? [`Change the Toolkit ${name(command.label) ?? "with no name"}`] : [];
    default: return [];
  }
};

/** One line for each item in the import list Connect read, by its id, with the verb the rest of Connect uses for that kind. A tool server on this Mac names what it runs. */
export const importWords = (preview: Json): Map<string, string> => new Map((Array.isArray(preview.items) ? preview.items : []).map(object).flatMap((item) => {
  const agents = Array.isArray(item.agents) ? item.agents.flatMap((agent) => name(agent) ?? []) : [];
  const from = agents.length > 0 ? ` from ${agents.join(" and ")}` : "";
  const runs = item.transport === "stdio" ? `Add the tool source ${name(item.label) ?? "with no name"}${from}. It runs ${commandLine({ command: String(item.command), args: Array.isArray(item.args) ? item.args.map(String) : [] })} on this Mac${typeof item.note === "string" ? `. ${item.note.replace(/\s+/g, " ").trim()}` : ""}` : undefined;
  const model = item.kind !== "model" ? undefined : item.askFirst === true && Array.isArray(item.settingNames) ? `Use the key in ${name(item.settingNames[0]) ?? "your environment"} for ${name(item.label) ?? "a model source"}` : `Add the model source ${name(item.label) ?? "with no name"} at ${host(item.url) ?? "an address on this Mac"}`;
  return typeof item.itemId === "string" ? [[item.itemId, runs ?? model ?? `Add ${item.kind === "skill" ? "the Skill " : item.kind === "plugin" ? "the plugin " : ""}${name(item.label) ?? "an item"}${at(item.url)}${from}`] as const] : [];
}));
