/*
 * What the window says a tab's ask will do. The words come from the plan Connect prepared and sent
 * back to that tab, or from the import list Connect read from the harnesses, and from Connect's own
 * records. Nothing the tab sends with its ask reaches them, and each name is cut to one short line.
 */
import type { DatabaseSync } from "node:sqlite";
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
    case "add_model": return [`add the model source ${name(command.provider) ?? "with no name"}${at(command.endpoint)}`];
    case "add_tool_source": return [host(command.source) === undefined ? `add a tool source that runs ${name(command.source) ?? "a program"} on this Mac` : `add the tool source ${host(command.source)}`];
    case "add_agentcard": return ["add an AgentCard account"];
    case "reauthorize": return [`sign in to ${which()} again`];
    case "enable": return [`turn on ${which()}`];
    case "edit_connection": {
      const lines = [
        ...command.address === undefined ? [] : [`move ${which()} to ${host(command.address) ?? name(command.address)}`],
        ...command.credential === undefined ? [] : [`give ${which()} a new key`],
        ...typeof command.proxy !== "string" ? [] : [command.proxy === "direct" ? `send ${which()} past your proxy` : `send ${which()} through the proxy ${host(command.proxy) ?? "you typed"}`],
        ...typeof command.server !== "string" ? [] : [`point ${which()} at ${host(command.server) ?? name(command.server)}`],
        ...command.rules === undefined || command.rules === null ? [] : [`change the rules for ${which()}`],
      ];
      return lines.length > 0 ? lines : [`change ${which()}`];
    }
    default: return [];
  }
};

const agentWords = (database: DatabaseSync, plan: Json, command: Json): string[] => {
  const who = harness(database, command.agentId);
  const first = { attach: `attach ${who}`, attach_model: `let ${who} use your models in Connect`, acquire: `install ${who}`, update: `update ${who}`, repair: command.newPass === true ? `give ${who} a new pass` : `repair ${who}` }[String(command.kind)];
  const skills = Array.isArray(plan.skillsToAdd) ? plan.skillsToAdd.map((skill) => `add the Skill ${name(object(skill).label) ?? "with no name"} to ${who}`) : [];
  return first === undefined ? [] : [first, ...skills];
};

const packageWords = (plan: Json, command: Json): string[] => {
  const manifest = object(plan.manifest);
  const source = object(manifest.source);
  const label = name(manifest.label) ?? name(command.label) ?? "with no name";
  const from = source.kind === "integrations_surface" ? ` from ${name(source.domain)}` : source.kind === "skill_library" && source.origin !== "own" ? at(source.locator) : "";
  const notes = Array.isArray(plan.notes) ? plan.notes.flatMap((note) => name(note) ?? []) : [];
  return [command.kind === "install" ? `add the Package ${label}${from}` : `change the Package ${label}`, ...notes];
};

/** The lines for a ready plan Connect prepared, or none when Connect cannot name the change. */
export const planWords = (database: DatabaseSync, plan: Json): string[] => {
  const command = object(plan.command);
  switch (plan.schema) {
    case "ConnectionPlanV1": return connectionWords(database, command);
    case "AgentPlanV1": return agentWords(database, plan, command);
    case "PackagePlanV1": return packageWords(plan, command);
    case "ToolkitPlanV1": return command.kind === "create" ? [`make the Toolkit ${name(command.label) ?? "with no name"}`] : command.kind === "update" ? [`change the Toolkit ${name(command.label) ?? "with no name"}`] : [];
    default: return [];
  }
};

/** One line for each item in the import list Connect read, by its id. */
export const importWords = (preview: Json): Map<string, string> => new Map((Array.isArray(preview.items) ? preview.items : []).map(object).flatMap((item) => {
  const agents = Array.isArray(item.agents) ? item.agents.flatMap((agent) => name(agent) ?? []) : [];
  return typeof item.itemId === "string" ? [[item.itemId, `import ${name(item.label) ?? "an item"}${at(item.url)}${agents.length > 0 ? ` from ${agents.join(" and ")}` : ""}`] as const] : [];
}));
