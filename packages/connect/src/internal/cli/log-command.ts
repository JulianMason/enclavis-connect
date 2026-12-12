import { toolCallName } from "../../contracts/operation-label.js";
import type { ToolCallLogEntryV1, ToolCallLogV1 } from "../../contracts/tool-call-types.js";
import { requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect log [--limit <1 to 500>] [--tool <name>] [--failed] [--json]";

const outcomeWords: Record<ToolCallLogEntryV1["outcome"], string> = {
  succeeded: "done", failed: "failed", waiting_for_approval: "waiting for approval", running: "running", effect_unknown: "result unknown",
};
const approvalWords: Record<NonNullable<ToolCallLogEntryV1["approval"]>["status"], string> = {
  pending: "approval pending", approved: "approved by you", denied: "denied by you", not_answered: "approval not answered",
};

/* An answer the owner let a harness give is never shown as the owner's own. */
const answeredWhere = { harness: "in the harness's own prompt", model: "by the harness's model", press: "by your press in Enclavis" } as const;

const line = (entry: ToolCallLogEntryV1): string => {
  const at = entry.occurredAt.replace("T", " ").slice(0, 19);
  if (entry.harnessUpdate !== undefined) return [at, entry.agent.label, entry.harnessUpdate.said].join("  |  ");
  const parts = [at, entry.agent.label, toolCallName(entry.tool), entry.account?.label ?? "no account", outcomeWords[entry.outcome]];
  if (entry.project !== undefined) parts.push(`in project ${entry.project}`);
  if (entry.durationMs !== undefined) parts.push(`${entry.durationMs} ms`);
  if (entry.approval?.via === "setting") parts.push("allowed by your setting");
  else if (entry.approval !== undefined) parts.push(entry.approval.via === "harness" || entry.approval.via === "model" || entry.approval.via === "press" ? `${entry.approval.status} ${answeredWhere[entry.approval.via]}` : `${approvalWords[entry.approval.status]}${entry.approval.via === "notification" ? " from the notification" : ""}`);
  if (entry.failure !== undefined) parts.push(entry.failure.message);
  return `${entry.parentInvocationId === undefined ? "" : "  inside code: "}${parts.join("  |  ")}`;
};

/** Prints recent tool calls from the daemon's invocation ledger. */
export const runLogCommand = async (args: readonly string[]): Promise<number> => {
  const query: { limit?: number; tool?: string; failed?: boolean } = {};
  let json = false;
  for (let index = 0; index < args.length; index += 1) {
    const flag = args[index];
    if (flag === "--json") json = true;
    else if (flag === "--failed") query.failed = true;
    else if (flag === "--limit" && /^[0-9]{1,3}$/.test(args[index + 1] ?? "") && Number(args[index + 1]) >= 1 && Number(args[index + 1]) <= 500) { query.limit = Number(args[index + 1]); index += 1; }
    else if (flag === "--tool" && (args[index + 1] ?? "").trim().length > 0) { query.tool = args[index + 1]; index += 1; }
    else { console.error(usage); return 2; }
  }
  const log = await requestControl("invocations.tool_calls", "query", query) as ToolCallLogV1;
  if (json) { process.stdout.write(`${JSON.stringify(log, null, 2)}\n`); return 0; }
  if (log.entries.length === 0) { process.stdout.write("No tool calls match.\n"); return 0; }
  process.stdout.write(`${log.entries.map(line).join("\n")}\nShowing ${log.entries.length} of ${log.matched} tool calls, newest first.\n`);
  return 0;
};
