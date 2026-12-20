import { startedByAll } from "../persistence/trial-store.js";
import type { DatabaseSync } from "node:sqlite";
import type { AgentSnapshotV1, ConnectionSnapshotV1 } from "../../contracts/types.js";
import type { ToolCallLogEntryV1, ToolCallLogQueryV1, ToolCallLogV1, ToolCallOutcomeV1 } from "../../contracts/tool-call-types.js";
import { agentLabelResolver } from "./agent-label.js";
import { BUILT_TOOLS_SOURCE } from "../persistence/built-tool-store.js";
import { withBuiltToolEvents } from "./built-tool-activity.js";
import { trustActivity } from "./trust-activity.js";
import { agentLabelFor as sessionAgent } from "./agent-label.js";
import { webhookActivity } from "./webhook-activity.js";
import { harnessUpdateActivity } from "../agents/harness-updates.js";
import { frozenLoginBinding } from "../../catalogue/frozen-policy.js";
import { HARNESS_TOOL_SCHEMA } from "../agents/harness-tool-gate.js";
import { cloudConnectionOf, cloudUse } from "../credentials/cloud-lease.js";

type Row = {
  readonly invocation_id: string; readonly attachment_id: string; readonly resource_address: string; readonly lifecycle_state: string;
  readonly failure_reason: string | null; readonly failure_message: string | null; readonly effect_reason: string | null; readonly continuation_kind: "approval" | "authorization" | null;
  readonly approval_decision: "approve" | "deny" | null; readonly answered_via: "notification" | "harness" | "model" | "press" | "setting" | null; readonly parent_invocation_id: string | null; readonly created_at: string; readonly updated_at: string; readonly upstream_ms: number | null; readonly policy_context: string;
};
/** The project a call was made in, by the name it had then, from the call's own ledger row. */
const projectNamed = (context: string): string | undefined => { try { const name = (JSON.parse(context) as { projectName?: unknown }).projectName; return typeof name === "string" ? name : undefined; } catch { return undefined; } };
type Address = { readonly schema?: unknown; readonly operationKey?: unknown; readonly connectionId?: unknown; readonly resourceKind?: unknown; readonly tool?: unknown; readonly label?: unknown; readonly accountLabel?: unknown };

export const toolCallLogDefaultLimit = 50;
export const toolCallLogMaximumLimit = 500;

/** Which ledger rows are tool calls: a code run, or a call to a tool. Catalogue
 *  callbacks made from inside code are not. `address` must hold valid JSON. */
export const isToolCall = (address: string): string => `(json_extract(${address}, '$.schema') = 'ConductorAddressV1' OR (json_extract(${address}, '$.schema') = 'ResourceAddressV1' AND json_extract(${address}, '$.resourceKind') = 'tool'))`;

/** "github.createIssue" also answers to "create issue", the way the Activity page names it. */
const words = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_./:-]+/g, " ").toLowerCase();
/** The Enclavis accounts a code run drew a lease for, from its own ledger row. */
const cloudUsesOf = (context: string): string[] => { try { const used = (JSON.parse(context) as { cloudUses?: unknown }).cloudUses; return Array.isArray(used) ? used.filter((id): id is string => typeof id === "string") : []; } catch { return []; } };
const terminal = new Set(["succeeded", "failed", "effect_unknown"]);
const outcomeOf = (state: string): ToolCallOutcomeV1 =>
  state === "succeeded" || state === "failed" || state === "effect_unknown" ? state : state === "approval_pending" ? "waiting_for_approval" : "running";
const approvalOf = (row: Row): ToolCallLogEntryV1["approval"] => {
  // A call the owner's trust setting let through with no card reads as allowed by that setting, and one the person said no to in the harness's own prompt as denied there.
  if (row.continuation_kind === null) return row.answered_via === "setting" ? { kind: "approval", status: "approved", via: "setting" } : row.answered_via === "harness" && row.failure_reason === "permission_denied" ? { kind: "approval", status: "denied", via: "harness" } : undefined;
  // An approval that expired, or that Connect closed on a restart or a stop, is stored as deny; only the owner's own Deny reads as denied.
  const status = row.approval_decision === "approve" ? "approved" : row.approval_decision === "deny" && row.failure_message === "the owner denied this invocation" ? "denied" : terminal.has(row.lifecycle_state) ? "not_answered" : "pending";
  return { kind: row.continuation_kind, status, ...(row.answered_via !== null && (status === "approved" || status === "denied") ? { via: row.answered_via } : {}) };
};
const duration = (row: Row): number | undefined => {
  if (!terminal.has(row.lifecycle_state)) return undefined;
  const value = Date.parse(row.updated_at) - Date.parse(row.created_at);
  return Number.isFinite(value) && value >= 0 ? value : undefined;
};

/**
 * Reads tool calls from the one invocation ledger. Catalogue callbacks made
 * from inside code are not tool calls and stay out; the tool calls code makes
 * appear with their parent.
 */
export const projectToolCallLog = (database: DatabaseSync, agents: AgentSnapshotV1, connections: readonly ConnectionSnapshotV1[], query: ToolCallLogQueryV1 = {}): ToolCallLogV1 => {
  const agentLabel = agentLabelResolver(database, agents);
  const accountLabels = new Map<string, string>([
    ...connections.flatMap((snapshot) => snapshot.toolSources.map((item) => [item.connectionId, item.label] as const)),
    ...(database.prepare("SELECT connection_id, label, account_label FROM tool_connections").all() as { connection_id: string; label: string; account_label: string | null }[])
      .map((row) => [row.connection_id, cloudConnectionOf(row.account_label ?? undefined) === undefined ? row.label : cloudUse(row.label)] as const),
  ]);
  const toolLabels = new Map(connections.flatMap((snapshot) => snapshot.toolSources.flatMap((item) => (item.detail?.operations ?? [])
    .filter((operation) => operation.label !== operation.operationKey)
    .map((operation) => [`${item.connectionId}\u0000${operation.operationKey}`, operation.label] as const))));
  const built = new Set((database.prepare("SELECT connection_id FROM tool_connections WHERE protocol = 'custom' AND source = ?").all(BUILT_TOOLS_SOURCE) as { connection_id: string }[]).map((row) => row.connection_id));
  // A schedule's own run row names the call, so a harness cannot pass its call off as scheduled.
  // Unscheduled built tools offer Stop once they reach a step, wait or sleep.
  const stepping = new Set((database.prepare("SELECT DISTINCT invocation_id FROM built_tool_steps").all() as { invocation_id: string }[]).map((row) => row.invocation_id));
  const started = startedByAll(database);
  // A completed program can still have a live wake. Keep its actual program receipt in Activity.
  const cancellable = new Set(database.prepare(`SELECT r.invocation_id FROM schedule_runs r JOIN invocations i USING(invocation_id)
    WHERE r.result IN ('running','waiting') AND ((r.reason IS NULL AND i.lifecycle_state IN ('accepted','dispatching','approval_pending'))
      OR (r.outcome = 'waking' AND r.reason NOT LIKE 'Stop requested%'))`).all().map(row => row.invocation_id));
  // An unawaited child can outlast its program. Only the child offers Stop in that
  // interval: the completed parent is not evidence that a wake has started.
  const openPrograms = new Set(database.prepare(`SELECT r.invocation_id FROM schedule_runs r JOIN schedules s USING(schedule_id)
    WHERE s.script_code IS NOT NULL AND r.result IN ('running','waiting') AND r.reason IS NULL AND r.outcome IS NULL`).all().map(row => row.invocation_id));
  const rows = database.prepare(`SELECT invocation_id, attachment_id, resource_address, lifecycle_state, failure_reason, failure_message, effect_reason, continuation_kind, approval_decision, (SELECT via FROM approval_answers WHERE approval_answers.invocation_id = invocations.invocation_id) AS answered_via, parent_invocation_id, created_at, updated_at, upstream_ms, policy_context
    FROM invocations WHERE model_attempt_format = 'legacy' AND json_valid(resource_address) AND (${isToolCall("resource_address")} OR json_extract(resource_address, '$.schema') = '${HARNESS_TOOL_SCHEMA}')
    ORDER BY created_at DESC, invocation_id`).all() as Row[];
  const wanted = query.tool?.trim().toLowerCase();
  const limit = Math.min(Math.max(query.limit ?? toolCallLogDefaultLimit, 1), toolCallLogMaximumLimit);
  const offset = Math.max(query.offset ?? 0, 0);
  const entries: ToolCallLogEntryV1[] = [];
  for (const row of rows) {
    const address = JSON.parse(row.resource_address) as Address;
    const code = address.schema === "ConductorAddressV1";
    // A harness's own call names itself: its tool, what it did, and whose tools it used.
    const own = address.schema === HARNESS_TOOL_SCHEMA;
    const operationKey = code ? "execute" : own && typeof address.tool === "string" ? address.tool : typeof address.operationKey === "string" ? address.operationKey : "unknown";
    const used = code ? cloudUsesOf(row.policy_context) : [];
    const connectionId = own ? "harness" : typeof address.connectionId === "string" ? address.connectionId : used[0];
    const label = own ? (typeof address.label === "string" ? address.label : undefined) : code || connectionId === undefined ? undefined : toolLabels.get(`${connectionId}\u0000${operationKey}`);
    const outcome = outcomeOf(row.lifecycle_state);
    if (query.failed === true && outcome !== "failed" && outcome !== "effect_unknown") continue;
    if (query.waiting === true && outcome !== "waiting_for_approval") continue;
    // A reference a harness was given finds its run: the whole id, or its first eight characters or more.
    const referenced = wanted !== undefined && wanted.length >= 8 && row.invocation_id.startsWith(wanted);
    if (wanted !== undefined && wanted.length > 0 && !referenced && !operationKey.toLowerCase().includes(wanted) && !words(operationKey).includes(wanted) && !(label?.toLowerCase().includes(wanted)) && !(code && "run code".includes(wanted))) continue;
    const approval = approvalOf(row);
    const parent = row.parent_invocation_id;
    const scheduledChild = parent !== null && (started.get(parent) === "schedule" || started.get(parent) === "webhook");
    const stoppable = scheduledChild ? openPrograms.has(parent) && !terminal.has(row.lifecycle_state)
      : cancellable.has(row.invocation_id) || (started.get(row.invocation_id) !== "schedule" && started.get(row.invocation_id) !== "webhook" && outcome === "running" && connectionId !== undefined && built.has(connectionId) && stepping.has(row.invocation_id));
    const durationMs = duration(row);
    const project = projectNamed(row.policy_context);
    const login = frozenLoginBinding(row.policy_context);
    entries.push({
      invocationId: row.invocation_id,
      occurredAt: row.created_at,
      ...(terminal.has(row.lifecycle_state) ? { settledAt: row.updated_at } : {}),
      agent: { attachmentId: row.attachment_id, label: agentLabel(row.attachment_id) },
      tool: { kind: code ? "code" : "tool", operationKey, ...(label === undefined ? {} : { label }) },
      ...(connectionId === undefined ? {} : { account: { connectionId, label: own && typeof address.accountLabel === "string" ? address.accountLabel : used.length > 0 ? used.map((id) => accountLabels.get(id) ?? "Removed account").join(", ") : accountLabels.get(connectionId) ?? "Removed account" } }),
      outcome,
      ...(row.failure_reason === null || row.failure_message === null ? {} : { failure: { reason: row.failure_reason, message: row.failure_message } }),
      ...(row.effect_reason === null ? {} : { failure: { reason: row.effect_reason, message: "Connect does not know whether this call finished." } }),
      ...(durationMs === undefined ? {} : { durationMs }),
      ...(durationMs === undefined || row.upstream_ms === null ? {} : { upstreamMs: Math.min(row.upstream_ms, durationMs) }),
      ...(approval === undefined ? {} : { approval }),
      ...(row.parent_invocation_id === null ? {} : { parentInvocationId: row.parent_invocation_id }),
      ...(project === undefined ? {} : { project }),
      // A use of a saved login names the login checked before the call, from the call's own ledger row. Its value is never in the call.
      ...(login === undefined ? {} : { login: { title: login.title } }),
      ...(started.get(row.invocation_id) === "schedule" ? { scheduled: true as const } : {}),
      ...(started.has(row.invocation_id) ? { startedBy: started.get(row.invocation_id)! } : {}),
      ...(stoppable ? { stoppable: true as const } : {}),
    });
  }
  // A disconnect whose provider sign out failed or got no answer: Connect removed the grant here, but the provider may still hold it.
  const unrevoked = (database.prepare("SELECT operation_id, connection_id, updated_at FROM oauth_operations WHERE operation_kind = 'revoke' AND lifecycle_state IN ('failed', 'effect_unknown')").all() as { operation_id: string; connection_id: string; updated_at: string }[])
    .filter(() => query.waiting !== true && (wanted === undefined || wanted.length === 0 || "sign out at the provider".includes(wanted)))
    .map((row): ToolCallLogEntryV1 => ({ invocationId: `revoke-${row.operation_id}`, occurredAt: row.updated_at, agent: { attachmentId: "owner", label: "You" }, tool: { kind: "tool", operationKey: "sign_out", label: "Sign out at the provider" }, account: { connectionId: row.connection_id, label: accountLabels.get(row.connection_id) ?? "Removed account" }, outcome: "failed", failure: { reason: "revoke_unconfirmed", message: "The provider did not confirm it ended the grant." } }));
  const sessions: ToolCallLogEntryV1[] = query.waiting ? [] : database.prepare("SELECT * FROM session_reads WHERE refused >= ? AND instr(lower(label), ?) > 0 ORDER BY seq DESC LIMIT ?")
    .all(query.failed ? 1 : 0, query.tool?.trim().toLowerCase() ?? "", (query.offset ?? 0) + (query.limit ?? 500)).map((row) => ({
      invocationId: `session-${row.seq}`, occurredAt: String(row.at), agent: { attachmentId: String(row.attachment), label: row.agent === "owner" ? "You" : row.agent === "connect" ? "Connect" : sessionAgent(agents, String(row.agent)) },
      // Logins rows are reads and syncs of browser logins (logins-browsers.ts): counts and sites, never a value.
      tool: { kind: "tool", operationKey: String(row.action), label: String(row.label) }, account: row.action === "logins" ? { connectionId: "logins", label: "Logins" } : { connectionId: "sessions", label: "Past sessions" }, outcome: row.refused ? "failed" : "succeeded",
    }));
  // Each use of a key or a leased token from Enclavis (credentials/key-uses.ts): who ran the call, whose key, which tool. Never a value.
  const keyUses: ToolCallLogEntryV1[] = query.waiting ? [] : (database.prepare("SELECT seq, at, connection_id, said, who, action, status, status GLOB '[23][0-9][0-9]' OR status = 'answered' AS ok FROM key_uses WHERE (?1 = 0 OR NOT ok) AND (instr(lower(said), ?2) > 0 OR instr(lower(who), ?2) > 0) ORDER BY seq DESC LIMIT ?3")
    .all(query.failed ? 1 : 0, query.tool?.trim().toLowerCase() ?? "", (query.offset ?? 0) + (query.limit ?? 500)) as { seq: number; at: string; connection_id: string; said: string; who: string; action: string; status: string; ok: number }[]).map((row) => ({
      invocationId: `key-use-${row.seq}`, occurredAt: row.at, agent: { attachmentId: "harness", label: row.who }, tool: { kind: "tool", operationKey: "key_use", label: row.said }, account: { connectionId: row.connection_id, label: "Enclavis" },
      ...(row.ok ? { outcome: "succeeded" as const } : { outcome: "failed" as const, failure: { reason: "key_use", message: row.status === "no_answer" ? `${row.action} got no answer.` : `${row.action} got ${row.status}.` } }),
    }));
  const all = [...sessions, ...keyUses, ...withBuiltToolEvents(database, agents, entries, query), ...unrevoked, ...trustActivity(database, agents, query), ...webhookActivity(database, query), ...harnessUpdateActivity(database, query)].sort((left, right) => right.occurredAt.localeCompare(left.occurredAt));
  return { schema: "ToolCallLogV1", matched: all.length, entries: all.slice(offset, offset + limit) };
};
