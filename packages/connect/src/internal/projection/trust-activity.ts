import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1 } from "../../contracts/types.js";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1 } from "../../contracts/tool-call-types.js";
import { durationWords, listTrustChanges, TRUST, type TrustKey, type TrustValue } from "../trust/trust-settings.js";
import { CLOUD_PAIRED } from "../persistence/paired-device-store.js";
import { agentLabelFor } from "./agent-label.js";

const where = (scope: string, agents: AgentSnapshotV1, connections: ReadonlyMap<string, string>): string => {
  if (scope === "home") return "for every harness";
  const [level, ...rest] = scope.split(":"); const id = rest.join(":");
  return level === "harness" ? `for ${agentLabelFor(agents, id)}` : level === "connection" ? `for ${connections.get(id) ?? "a removed connection"}` : "for one schedule";
};

/** A trust value in the words the Trust page uses. */
export const trustWords = (key: TrustKey, value: TrustValue): string => {
  const kind = TRUST[key].kind;
  if (kind === "switch") return value === true ? "On" : "Off";
  if (kind === "duration") return durationWords(value);
  return value === null ? "No limit" : String(value);
};

/** Each change to a trust setting is a row in Activity: who changed it, at which level, and to what. */
export const trustActivity = (database: DatabaseSync, agents: AgentSnapshotV1, query: ToolCallLogQueryV1): readonly ToolCallLogEntryV1[] => {
  if (query.failed === true || query.waiting === true) return [];
  const wanted = query.tool?.trim().toLowerCase() ?? "";
  const connections = new Map((database.prepare("SELECT connection_id, label FROM tool_connections").all() as { connection_id: string; label: string }[]).map((row) => [row.connection_id, row.label] as const));
  return listTrustChanges(database).filter((change) => Object.hasOwn(TRUST, change.key) || change.key === "browser_change" || change.key === "harness_hook" || change.key === "harness_restore" || change.key === "phone_change" || change.key === "key_change" || change.key === "sign_in_handover").flatMap((change): ToolCallLogEntryV1[] => {
    // Connect's hook in a harness was taken out, put back, or waits for the person to trust it (harness-tool-gate.ts),
    // or Connect put back its own settings in a harness after something changed them (agent-discovery-owner.ts).
    if (change.key === "harness_hook" || change.key === "harness_restore") {
      const hook = change.key === "harness_hook";
      const label = change.note ?? (hook ? "The hook Connect uses changed" : "Connect put back its settings");
      if (wanted.length > 0 && !label.toLowerCase().includes(wanted) && !(hook ? "own tools hook" : "settings").includes(wanted)) return [];
      return [{ invocationId: `trust-${change.seq}`, occurredAt: change.at, agent: { attachmentId: "harness", label: agentLabelFor(agents, change.scope.slice("harness:".length)) }, tool: { kind: "tool", operationKey: change.key, label }, account: { connectionId: "harness", label: hook ? "Own tools" : "Settings" }, outcome: "succeeded", trust: { said: `${label}.` } }];
    }
    // A setup change a browser tab made by link or by Approve in the window, or one a program asked for and the window approved (browser-access.ts).
    if (change.key === "browser_change") {
      const label = JSON.parse(change.value) as string;
      const from = change.scope === "program" ? "Program" : "Browser";
      if (wanted.length > 0 && !label.toLowerCase().includes(wanted) && !from.toLowerCase().includes(wanted)) return [];
      return [{ invocationId: `trust-${change.seq}`, occurredAt: change.at, agent: { attachmentId: "person", label: "You" }, tool: { kind: "tool", operationKey: "browser_change", label }, account: { connectionId: change.scope === "program" ? "program" : "browser", label: from }, outcome: "succeeded", trust: { said: `${change.note ?? "From the browser"}.` } }];
    }
    // A phone paired for the phone remote, removed, that removed itself, or that paired the team cloud (paired-device-store.ts). The note is the phone's name.
    if (change.key === "phone_change") {
      const label = JSON.parse(change.value) as string;
      if (wanted.length > 0 && !label.toLowerCase().includes(wanted) && !(change.note ?? "").toLowerCase().includes(wanted)) return [];
      return [{ invocationId: `trust-${change.seq}`, occurredAt: change.at, agent: label === "Removed itself" || label === CLOUD_PAIRED ? { attachmentId: "phone", label: change.note ?? "A phone" } : { attachmentId: "person", label: "You" }, tool: { kind: "tool", operationKey: "phone_change", label }, account: { connectionId: "phone", label: "Phone" }, outcome: "succeeded", trust: { said: `${change.note ?? "A phone"}.` } }];
    }
    // A key the member added from Enclavis over their browser link, or removed from there or by the team cloud (connection-keys.ts). The note is the whole line.
    if (change.key === "key_change") {
      const label = change.note ?? "A key from Enclavis changed";
      if (wanted.length > 0 && !label.toLowerCase().includes(wanted) && !"enclavis".includes(wanted)) return [];
      return [{ invocationId: `trust-${change.seq}`, occurredAt: change.at, agent: change.scope === "cloud" ? { attachmentId: "phone", label: "Enclavis team cloud" } : { attachmentId: "person", label: "You" }, tool: { kind: "tool", operationKey: "key_change", label }, account: { connectionId: "enclavis", label: "Enclavis" }, outcome: "succeeded", trust: { said: `${label}.` } }];
    }
    // Sign ins this Mac handed its cloud computer (sign-in-handover.ts). The note is the whole line and names no secret.
    if (change.key === "sign_in_handover") {
      const label = change.note ?? "Sent your sign-ins to your cloud computer";
      if (wanted.length > 0 && !label.toLowerCase().includes(wanted) && !"sign-ins cloud computer".includes(wanted)) return [];
      return [{ invocationId: `trust-${change.seq}`, occurredAt: change.at, agent: { attachmentId: "person", label: "You" }, tool: { kind: "tool", operationKey: "sign_in_handover", label }, account: { connectionId: "device", label: "Cloud computer" }, outcome: "succeeded", trust: { said: `${label}.` } }];
    }
    const key = change.key as TrustKey;
    const label = TRUST[key].label;
    if (wanted.length > 0 && !label.toLowerCase().includes(wanted) && !"permissions trust".includes(wanted)) return [];
    const value = JSON.parse(change.value) as TrustValue | "inherit";
    const harness = change.scope.startsWith("harness:") ? agentLabelFor(agents, change.scope.slice("harness:".length)) : "a harness";
    const said = change.origin === "harness"
      ? value === "inherit" ? `${change.note ?? "The harness's own setting changed"}.` : `${change.note ?? "From the harness's own setting"}: ${trustWords(key, value)}. Your own choice still wins.`
      : value === "inherit" ? `Back to the setting below, ${where(change.scope, agents, connections)}.` : TRUST[key].levels.length === 1 ? `${trustWords(key, value)}.` : `${trustWords(key, value)}, ${where(change.scope, agents, connections)}.`;
    return [{
      invocationId: `trust-${change.seq}`,
      occurredAt: change.at,
      agent: { attachmentId: change.origin, label: change.origin === "harness" ? harness : change.origin === "preset" ? "You, with a preset" : "You" },
      tool: { kind: "tool", operationKey: key, label },
      account: { connectionId: "trust", label: "Permissions" },
      outcome: "succeeded",
      trust: { said },
    }];
  });
};
