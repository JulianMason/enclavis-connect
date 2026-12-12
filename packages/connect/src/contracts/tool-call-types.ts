import type { BuiltToolEventKindV1 } from "./built-tool-types.js";

/** What happened to one tool call, in the words the owner reads. */
export type ToolCallOutcomeV1 = "succeeded" | "failed" | "waiting_for_approval" | "running" | "effect_unknown";

/**
 * One tool call read from the invocation ledger. It carries no arguments and
 * no result: those stay in the ledger behind the invocation id.
 */
export interface ToolCallLogEntryV1 {
  readonly invocationId: string;
  readonly occurredAt: string;
  readonly settledAt?: string;
  readonly agent: { readonly attachmentId: string; readonly label: string };
  /** `label` is the tool's name in its connection's catalogue. It is absent for
   *  code, for a tool whose connection is gone, and where the catalogue holds
   *  only the key. */
  readonly tool: { readonly kind: "tool" | "code"; readonly operationKey: string; readonly label?: string };
  readonly account?: { readonly connectionId: string; readonly label: string };
  readonly outcome: ToolCallOutcomeV1;
  readonly failure?: { readonly reason: string; readonly message: string };
  readonly durationMs?: number;
  /** Of that time, how long the call waited on the tool itself. */
  readonly upstreamMs?: number;
  readonly approval?: { readonly kind: "approval" | "authorization"; readonly status: "pending" | "approved" | "denied" | "not_answered"; readonly via?: "notification" | "harness" | "model" | "press" | "setting" };
  readonly parentInvocationId?: string;
  /** The project the harness was started in with enclavis-connect run, by the name it had then. */
  readonly project?: string;
  /** A tool a harness built: the version a run used, or what happened to the tool. */
  readonly builtTool?: { readonly event: BuiltToolEventKindV1; readonly version: number };
  /** A schedule started this call, as the harness it belongs to. */
  readonly scheduled?: true;
  /** What started this call when no harness asked: a schedule, a webhook, a trial the person ran from the review sheet, or the check Connect runs while it attaches a harness. */
  readonly startedBy?: "schedule" | "webhook" | "trial" | "hand" | "screen" | "check";
  /** A built tool run that is going: Stop takes its power away at its next step, wait or change. */
  readonly stoppable?: true;
  /** A change to a trust setting: what it is now, and at which level, in the person's words. */
  readonly trust?: { readonly said: string };
  /** A use of a saved login, by the login's title. Its value is never here. */
  readonly login?: { readonly title: string };
  /** A call Enclavis forwarded to a webhook trigger: whether Connect took it, and why not, in the person's words. */
  readonly webhook?: { readonly accepted: boolean; readonly said: string };
  /** A harness Connect updated on its own, or tried to, said in the person's words. The harness is the row's agent. */
  readonly harnessUpdate?: { readonly said: string };
}

export interface ToolCallLogQueryV1 { readonly limit?: number; readonly offset?: number; readonly tool?: string; readonly failed?: boolean; readonly waiting?: boolean }
export interface ToolCallLogV1 { readonly schema: "ToolCallLogV1"; readonly matched: number; readonly entries: readonly ToolCallLogEntryV1[] }
