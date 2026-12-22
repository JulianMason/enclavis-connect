/*
 * Calls to the tools of an Enclavis team cloud (docs/contracts/cloud-source-v1.md). Each call carries its run as
 * _meta. A call the cloud holds for a person's yes waits here for asks.settled, then goes again with the same run,
 * so the cloud gives the real answer or its decline. A call whose wait ran out goes again in the background on a yes.
 */
import type { DatabaseSync } from "node:sqlite";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { HARNESS_HOLD_MS } from "../agents/approval-wait.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";
import type { ToolCallChannel, ToolCallResult } from "./mcp-client.js";

/** The account label of a source the cloud handed over with sources.pass, then its workspace id. */
export const SOURCE_ACCOUNT_PREFIX = "enclavis-source:";
export type CloudRun = { readonly clientRequestId: string; readonly ordinal: number; readonly doer: string };
type Decision = "approve" | "deny";
interface Listed { readonly at: number; readonly connectionId: string; readonly send: (pass: string) => Promise<unknown>; waiter?: (decision: Decision) => void }

// ponytail: held in memory, so a restart forgets the calls still waiting for a yes; persist them if that matters.
const asks = new Map<string, Listed[]>();
const DAY_MS = 86_400_000;

const waitingAsk = (result: ToolCallResult): string | undefined => {
  if (result.outcome !== "answered") return undefined;
  const content = result.result.structuredContent as { schema?: unknown; askId?: unknown } | undefined;
  return content?.schema === "EnclavisApprovalRequiredV1" && typeof content.askId === "string" ? content.askId : undefined;
};

/** One call with its run. A wait for a person's yes ends with the cloud's own answer to the same call sent again. */
export const callCloudSource = async (calls: ToolCallChannel, source: string, secret: string | undefined, operationKey: string, input: Readonly<Record<string, unknown>>, budgetMs: number | undefined, context: { readonly run: CloudRun; readonly connectionId: string; readonly withdrawn?: () => boolean }): Promise<ToolCallResult> => {
  const { run, connectionId, withdrawn } = context;
  const started = performance.now();
  const left = (): number | undefined => budgetMs === undefined ? undefined : budgetMs - (performance.now() - started);
  const first = await calls.callTool(source, secret, operationKey, input, budgetMs, withdrawn, run);
  const askId = waitingAsk(first);
  if (askId === undefined) return first;
  const listed: Listed = { at: Date.now(), connectionId, send: (pass) => calls.callTool(source, pass, operationKey, input, undefined, undefined, run) };
  for (const [id, each] of asks) if (each.every((item) => Date.now() - item.at > DAY_MS)) asks.delete(id);
  asks.set(askId, [...(asks.get(askId) ?? []), listed]);
  // The harness stops a tool call at about a minute, so the wait leaves room for the second send.
  const hold = Math.min(HARNESS_HOLD_MS, (left() ?? HARNESS_HOLD_MS) - 15_000);
  const decision = hold <= 0 ? undefined : await new Promise<Decision | undefined>((resolve) => {
    listed.waiter = resolve;
    setTimeout(() => resolve(undefined), hold).unref();
  });
  listed.waiter = undefined;
  return decision === undefined ? first : await calls.callTool(source, secret, operationKey, input, left(), withdrawn, run);
};

/** asks.settled: wakes the calls still waiting, and on a yes sends again, one by one, those whose wait ran out. */
export const settleAsk = (askId: string, decision: Decision, passFor: (connectionId: string) => Promise<string | undefined>): void => {
  const listed = asks.get(askId) ?? [];
  asks.delete(askId);
  let chain: Promise<unknown> = Promise.resolve();
  for (const each of listed) {
    if (each.waiter !== undefined) each.waiter(decision);
    else if (decision === "approve") chain = chain.then(async () => { const pass = await passFor(each.connectionId); if (pass !== undefined) await each.send(pass); }).catch(() => undefined);
  }
};

/** The link ended: no call waits for the cloud's yes any longer. */
export const forgetAsks = (): void => asks.clear();

/** The run a call to a cloud source carries: one code mode program is one run, a direct call a run of its own. */
export const cloudSourceRun = (database: DatabaseSync, accountLabel: string | undefined, lineage: { readonly parentInvocationId: string; readonly childOrdinal: number } | undefined, invocationId: string, agentId: string | undefined): { readonly run?: CloudRun } => {
  if (accountLabel?.startsWith(SOURCE_ACCOUNT_PREFIX) !== true) return {};
  const name = agentId === undefined ? undefined : agentDisplayName(agentId) ?? signedInAppName(database, agentId);
  return { run: { clientRequestId: lineage?.parentInvocationId ?? invocationId, ordinal: lineage?.childOrdinal ?? 1, doer: `${name ?? "An agent"} in Connect`.slice(0, 200) } };
};
