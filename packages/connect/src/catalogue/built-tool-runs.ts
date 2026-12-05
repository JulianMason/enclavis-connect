import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolV1 } from "../contracts/built-tool-types.js";
import type { InvocationOutcomeV1, InvocationRequestV1 } from "../contracts/types.js";
import { findAttachedById } from "../internal/persistence/attachment-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { isBuiltToolsConnection } from "../internal/persistence/built-tool-store.js";
import { runStopped, stopRun } from "../internal/persistence/built-tool-step-store.js";
import { cancelInvocationApproval } from "../internal/persistence/invocation-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { actionKey } from "./built-tool-folder.js";
import { STOPPED_TEXT, wakeRun } from "./built-tool-steps.js";

const isObject = (value: unknown): value is Readonly<Record<string, unknown>> => typeof value === "object" && value !== null && !Array.isArray(value);
const refusal = (message: string): Error => Object.assign(new Error(message), { name: "ConnectRefusal" });
const page = 100;
type Row = { invocation_id: string; lifecycle_state: string; continuation_id: string | null; failure_reason: string | null; failure_message: string | null; result_inline: string | null; result_artifact_id: string | null; operation_key: string; created_at: string; updated_at: string };

const statusOf = (row: Row): string => {
  switch (row.lifecycle_state) {
    case "approval_pending": return "waiting";
    case "accepted": case "dispatching": return "running";
    case "succeeded": return "done";
    case "failed": return row.failure_reason === "cancelled" || row.failure_message?.startsWith(STOPPED_TEXT) === true ? "stopped" : "failed";
    case "effect_unknown": return "unknown";
    default: return row.lifecycle_state;
  }
};

/**
 * catalogue.runs for a built tool: start, read, list and stop runs of the same
 * tool that the same harness started. A start is a call like any other, under
 * the harness's Toolkit, approval, hold and running limit, so a tool gains no
 * power by starting itself. A stop works as the person's Stop does.
 */
export const builtToolRuns = ({ database, tool, attachmentId, invoke }: {
  readonly database: DatabaseSync;
  readonly tool: Pick<BuiltToolV1, "name" | "status" | "files">;
  readonly attachmentId: string;
  readonly invoke: ((request: InvocationRequestV1) => Promise<InvocationOutcomeV1>) | undefined;
}) => {
  const agentId = findAttachedById(database, attachmentId)?.agentId;
  const connections = (): string => JSON.stringify(listToolConnections(database).filter(isBuiltToolsConnection).map((row) => row.connectionId));
  const scope = `FROM invocations i WHERE ${agentId === undefined ? "i.attachment_id = ?" : "i.attachment_id IN (SELECT attachment_id FROM attachments WHERE agent_id = ?)"}
    AND json_extract(i.resource_address, '$.schema') = 'ResourceAddressV1' AND json_extract(i.resource_address, '$.connectionId') IN (SELECT value FROM json_each(?))
    AND (json_extract(i.resource_address, '$.operationKey') = ? OR substr(json_extract(i.resource_address, '$.operationKey'), 1, ?) = ?)`;
  const columns = "i.invocation_id, i.lifecycle_state, i.continuation_id, i.failure_reason, i.failure_message, i.result_inline, i.result_artifact_id, json_extract(i.resource_address, '$.operationKey') AS operation_key, i.created_at, i.updated_at";
  const scoped = [agentId ?? attachmentId, connections, tool.name, tool.name.length + 1, `${tool.name}.`] as const;
  const params = () => scoped.map((value) => typeof value === "function" ? value() : value);
  const one = (runId: unknown): Row => {
    const row = typeof runId === "string" ? database.prepare(`SELECT ${columns} ${scope} AND i.invocation_id = ?`).get(...params(), runId) as Row | undefined : undefined;
    if (row === undefined) throw refusal(`No run of ${tool.name} has that runId. Pass a runId that catalogue.runs.start or catalogue.runs.list gave.`);
    return row;
  };
  const summary = (row: Row) => ({
    runId: row.invocation_id, status: statusOf(row), startedAt: row.created_at,
    ...(row.operation_key === tool.name ? {} : { action: row.operation_key.slice(tool.name.length + 1) }),
    ...(["done", "failed", "stopped", "unknown"].includes(statusOf(row)) ? { endedAt: row.updated_at } : {}),
  });
  const start = async (request: Readonly<Record<string, unknown>>): Promise<unknown> => {
    if (invoke === undefined || tool.status !== "live") throw refusal("Only a live tool starts runs of itself. A trial cannot.");
    const called = actionKey(tool, request.action);
    if (typeof called === "string") throw refusal(called);
    const input = request.input ?? {};
    if (!isObject(input)) throw refusal("input must be a JSON object that the tool's inputSchema accepts.");
    if (request.key !== undefined && (typeof request.key !== "string" || request.key.length === 0 || request.key.length > 200)) throw refusal("key must be text of 1 to 200 characters. The same key starts one run only.");
    const connection = listToolConnections(database).find((row) => isBuiltToolsConnection(row) && row.lifecycleState === "connected");
    if (connection === undefined) throw refusal("Built tools is not connected, so no run started.");
    const clientRequestId = `run-${typeof request.key === "string" ? createHash("sha256").update(`${tool.name}\n${request.key}`).digest("hex") : randomUUID()}`;
    const pending = invoke({
      schema: "InvocationRequestV1", clientRequestId, attachmentId, catalogueRevision: currentAuthorityRevision(database), input: input as InvocationRequestV1["input"],
      address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: connection.connectionId, connectionGeneration: connection.generation, resourceKind: "tool", operationKey: called.key },
    });
    pending.catch((error: unknown) => console.error(JSON.stringify({ event: "built_tool_run_failed", message: error instanceof Error ? error.message : String(error) })));
    // A call refused before it ran answers at once; any other goes on without this run waiting for it.
    const notYet = Symbol("running");
    const early = await Promise.race([pending, Promise.resolve(notYet)]);
    if (early !== notYet && early.status === "failed") throw refusal(early.message);
    const runId = early !== notYet ? early.invocationId
      : (database.prepare("SELECT invocation_id FROM invocations WHERE attachment_id = ? AND (client_request_id = ? OR client_request_id LIKE ?) ORDER BY created_at DESC LIMIT 1").get(attachmentId, clientRequestId, `${clientRequestId}~attempt-%`) as { invocation_id: string } | undefined)?.invocation_id;
    if (runId === undefined) { const outcome = await pending; if (outcome.status === "failed") throw refusal(outcome.message); return { runId: outcome.invocationId }; }
    return summary(one(runId));
  };
  return async (request: unknown): Promise<unknown> => {
    const record = isObject(request) ? request : {};
    switch (record.op) {
      case "start": return start(record);
      case "get": {
        const row = one(record.runId);
        const status = statusOf(row);
        const result = status === "done" && row.result_inline !== null ? JSON.parse(row.result_inline) as unknown : undefined;
        return { ...summary(row), ...(result === undefined ? {} : { result }), ...(status === "done" && row.result_artifact_id !== null ? { note: "The result is too large to return here." } : {}), ...(["failed", "stopped"].includes(status) && row.failure_message !== null ? { message: row.failure_message } : {}) };
      }
      case "list": {
        if (record.before !== undefined && typeof record.before !== "string") throw refusal("before must be the startedAt of a run from an earlier page.");
        const rows = database.prepare(`SELECT ${columns} ${scope} AND i.created_at < ? ORDER BY i.created_at DESC LIMIT ${page + 1}`).all(...params(), record.before ?? "9999") as Row[];
        const runs = rows.slice(0, page).map(summary).filter((run) => record.status === undefined || run.status === record.status);
        return { runs, ...(rows.length > page ? { before: rows[page - 1]!.created_at } : {}) };
      }
      case "stop": {
        const row = one(record.runId);
        const at = new Date().toISOString();
        if (row.lifecycle_state === "approval_pending" && row.continuation_id !== null) { cancelInvocationApproval(database, { invocationId: row.invocation_id, continuationId: row.continuation_id }, at); return summary(one(row.invocation_id)); }
        if (row.lifecycle_state !== "accepted" && row.lifecycle_state !== "dispatching") return summary(row);
        if (!runStopped(database, row.invocation_id)) { stopRun(database, row.invocation_id, at); wakeRun(row.invocation_id); }
        return { ...summary(row), stopping: true };
      }
      default: throw refusal("catalogue.runs has start({ action?, input, key? }), get(runId), list({ status?, before? }) and stop(runId).");
    }
  };
};
