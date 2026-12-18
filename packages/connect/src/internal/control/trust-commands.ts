import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { agentLabelFor } from "../projection/agent-label.js";
import { enclavisChatAgentId } from "../agents/enclavis-chat-caller.js";
import { HARNESS_ASKS, harnessAskAllowed, listTrustRows, loosens, setTrust, TRUST, TRUST_PRESETS, trustValue, validTrustValue, type HarnessAskKind, type TrustKey, type TrustPlace, type TrustPreset } from "../trust/trust-settings.js";
import type { CommandResponse } from "./connection-commands.js";
import { harnessSuggestion, postureFile } from "../trust/trust-inherit.js";
import { listToolScopes } from "../persistence/tool-scope-store.js";
import type { TrustChangeV1, TrustReadV1 } from "../../contracts/trust-types.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

export type { TrustChangeV1 };

const placeOf = (scope: string): TrustPlace | undefined => {
  if (scope === "home") return {};
  const [level, ...rest] = scope.split(":"); const id = rest.join(":");
  if (id.length === 0 || id.length > 256) return undefined;
  return level === "harness" ? { agentId: id } : level === "connection" ? { connectionId: id } : level === "schedule" ? { scheduleId: id } : undefined;
};

/** Why a change cannot be made, or undefined when it can. */
const refusal = (change: TrustChangeV1): string | undefined => {
  if ("preset" in change) return Object.hasOwn(TRUST_PRESETS, change.preset) ? undefined : "That preset does not exist.";
  if (!Object.hasOwn(TRUST, change.key)) return "That setting does not exist.";
  const key = change.key as TrustKey;
  if ("window" in TRUST[key]) return process.platform === "win32" ? "Touch ID is a Mac feature, and Connect on Windows has no Windows Hello step yet. Approvals take your own --confirm on this computer." : process.platform === "linux" ? "Touch ID needs a Mac. On Linux, approve in the Connect window, or with --confirm on a headless Connect." : connectEnvironment.headless() ? "Touch ID needs a Mac with the Connect window. This Connect has no window, so approve with --confirm on your own command line." : "Touch ID is set in the Connect window.";
  if (key === "press_for_yes" && change.value === true && connectEnvironment.noMacDesktop()) return process.platform === "linux" ? "A press for yes needs a Mac. On Linux, approve in the Connect window, or with --confirm on a headless Connect." : "A press for yes needs the Connect window to catch your own click or key. This Connect has no window, so approve with --confirm on your own command line.";
  const level = change.scope === "home" ? "home" : change.scope.split(":")[0];
  if (placeOf(change.scope) === undefined || !(TRUST[key].levels as readonly string[]).includes(level ?? "")) return "That setting cannot be set there.";
  return change.value === "inherit" || validTrustValue(key, change.value) ? undefined : "That value does not fit this setting.";
};

const apply = (db: DatabaseSync, change: TrustChangeV1, at: string): void => {
  if ("preset" in change) { for (const [key, value] of Object.entries(TRUST_PRESETS[change.preset as TrustPreset])) setTrust(db, "home", key as TrustKey, value, at, "preset"); return; }
  setTrust(db, change.scope, change.key as TrustKey, change.value === "inherit" ? undefined : change.value, at);
};

/* Each key and place the change touches, read before and after it inside a savepoint that is always undone. */
const loosening = (db: DatabaseSync, change: TrustChangeV1): boolean => {
  const touched: (readonly [TrustKey, TrustPlace])[] = "preset" in change
    ? Object.keys(TRUST_PRESETS[change.preset as TrustPreset]).map((key) => [key as TrustKey, {}] as const)
    : [[change.key as TrustKey, placeOf(change.scope)!]];
  const [key, place] = touched[0]!;
  // Setting or clearing a more specific override can loosen a harness even when home is unchanged.
  if (place.connectionId || place.scheduleId) {
    const scopes = new Set(listTrustRows(db).filter(row => row.key === key && row.scope.startsWith("harness:")).map(row => row.scope));
    for (const scope of scopes) touched.push([key, { ...place, agentId: scope.slice("harness:".length) }]);
  }
  // The harness's own prompt ignores inherited preferences; Connect's tools do not.
  const kind = (Object.keys(HARNESS_ASKS) as HarnessAskKind[]).find(kind => HARNESS_ASKS[kind] === key);
  const skipsPrompt = () => place.agentId !== undefined && kind !== undefined && harnessAskAllowed(db, place.agentId, kind);
  const skipped = skipsPrompt();
  const before = touched.map(([key, place]) => trustValue(db, key, place));
  db.exec("SAVEPOINT trust_preview");
  try {
    apply(db, change, new Date().toISOString());
    return (!skipped && skipsPrompt()) || touched.some(([key, place], index) => loosens(key, before[index]!, trustValue(db, key, place)));
  }
  finally { db.exec("ROLLBACK TO trust_preview"); db.exec("RELEASE trust_preview"); }
};

/** The Trust page: every setting, what is in force at home, each harness's own setting as Connect read it, and recent changes. */
export const handleTrust = async (path: string, raw: string, database: DatabaseSync | undefined, agents: AgentAccess): Promise<CommandResponse | undefined> => {
  if (path !== "/trust/query" && path !== "/trust/preview" && path !== "/trust/change" && path !== "/trust/tighten" && path !== "/trust/value") return undefined;
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "trust_unavailable" }) };
  if (path === "/trust/value") { const asked = JSON.parse(raw) as { key: string }; return Object.hasOwn(TRUST, asked.key) ? { status: 200, body: JSON.stringify({ value: trustValue(database, asked.key as TrustKey) }) } : { status: 404, body: JSON.stringify({ error: "not_found" }) }; }
  if (path === "/trust/query") {
    const snapshot = await agents.snapshot({});
    const attached = [...new Set((database.prepare("SELECT agent_id FROM attachments WHERE lifecycle_state = 'attached' ORDER BY agent_id").all() as { agent_id: string }[]).map((row) => row.agent_id).filter((agentId) => agentId !== enclavisChatAgentId))];
    const read: TrustReadV1 = {
      schema: "TrustReadV1",
      settings: Object.entries(TRUST).map(([key, item]) => ({ key, ...item })),
      presets: Object.keys(TRUST_PRESETS),
      presetValues: TRUST_PRESETS,
      home: Object.fromEntries(Object.keys(TRUST).map((key) => [key, trustValue(database, key as TrustKey)])),
      rows: listTrustRows(database),
      harnesses: attached.map((agentId) => ({ agentId, label: agentLabelFor(snapshot, agentId) })),
      connections: database.prepare("SELECT connection_id AS connectionId, label FROM tool_connections WHERE lifecycle_state = 'connected' ORDER BY label").all() as { connectionId: string; label: string }[],
    };
    const connectionIds = read.connections.map((item) => item.connectionId);
    const scopes = listToolScopes(database);
    const suggestions = (database.prepare("SELECT agent_id, config_path FROM attachments WHERE lifecycle_state = 'attached' GROUP BY agent_id").all() as { agent_id: string; config_path: string }[]).flatMap(({ agent_id: agentId, config_path: configPath }) => {
      const path = postureFile(agentId, configPath);
      const already = connectionIds.every((connectionId) => scopes.some((scope) => scope.agentId === agentId && scope.connectionId === connectionId && scope.kind === "read"));
      if (path === undefined || already || harnessSuggestion(agentId, path) !== "read_only") return [];
      const label = agentLabelFor(snapshot, agentId);
      return [{ agentId, kind: "read_only" as const, text: `${label}'s own setting is read only. Suggestion: give it only the tools that read, on every connection.` }];
    });
    return { status: 200, body: JSON.stringify({ ...read, suggestions }) };
  }
  const change = JSON.parse(raw) as TrustChangeV1;
  const refused = refusal(change);
  if (refused !== undefined) return { status: 409, body: JSON.stringify({ error: "trust_refused", message: refused }) };
  const label = "preset" in change ? `the ${change.preset.replace(/_/g, " ")} preset` : TRUST[change.key as TrustKey].label;
  if (path === "/trust/preview") return { status: 200, body: JSON.stringify({ schema: "TrustPreviewV1", loosens: loosening(database, change), label }) };
  // Compare against the current settings in the same synchronous turn as the write.
  if (path === "/trust/tighten" && loosening(database, change)) return { status: 403, body: JSON.stringify({ error: "connect_window_required" }) };
  apply(database, change, new Date().toISOString());
  projectionChanged(database);
  return { status: 200, body: JSON.stringify({ schema: "TrustChangedV1" }) };
};
