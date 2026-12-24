import type { DatabaseSync } from "node:sqlite";
import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { addInputRule, listInputRules, removeInputRule, type InputRuleKindV1 } from "../toolkits/input-rules.js";
import { listFeedback, removeFeedback } from "../persistence/agent-feedback-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { answerHarnessQuestion } from "../agents/harness-questions.js";
import type { CommandResponse } from "./connection-commands.js";

/** An owner governance action and the route it runs on: input rules on tools, and Toolkits whose model may answer its own plain asks. */
export type GovernanceActionV1 = { readonly kind: "governance"; readonly path: `/governance/${string}`; readonly input: WireObject };

const keys = (value: WireObject, allowed: readonly string[], required: readonly string[] = allowed): boolean => Object.keys(value).every((key) => allowed.includes(key)) && required.every((key) => value[key] !== undefined);
const text = (value: WireValue | undefined, maximum = 256): value is string => isWireText(value) && value.length >= 1 && value.length <= maximum;
/* A program's model delegation ask: a label, how long, and the models when fewer than all. Connect checks the rest before the window shows it. */
const delegationAsked = (value: WireValue | undefined): boolean => isWireObject(value) && keys(value, ["label", "lifetimeMs", "models"], ["label"]) && text(value.label, 80)
  && (value.lifetimeMs === undefined || value.lifetimeMs === null || typeof value.lifetimeMs === "number" && Number.isSafeInteger(value.lifetimeMs))
  && (value.models === undefined || Array.isArray(value.models) && value.models.length >= 1 && value.models.length <= 64 && value.models.every((model) => text(model, 256)));
const ruleKinds: readonly InputRuleKindV1[] = ["allow_match", "ask_above", "block_value"];

const routes: Record<string, { readonly operation: "query" | "commit"; readonly path: GovernanceActionV1["path"]; readonly valid: (input: WireObject) => boolean }> = {
  "input_rules.read": { operation: "query", path: "/governance/input-rules", valid: (input) => keys(input, []) },
  "input_rules.change": { operation: "commit", path: "/governance/input-rules-change", valid: (input) => input.op === "remove"
    ? keys(input, ["op", "ruleId"]) && text(input.ruleId, 64)
    : input.op === "add" && keys(input, ["op", "connectionId", "operationKey", "field", "kind", "value"]) && text(input.connectionId, 128) && text(input.operationKey, 512) && text(input.field, 300) && ruleKinds.includes(input.kind as InputRuleKindV1) && text(input.value, 300) },
  "feedback.read": { operation: "query", path: "/governance/feedback", valid: (input) => keys(input, []) },
  "feedback.change": { operation: "commit", path: "/governance/feedback-change", valid: (input) => keys(input, ["feedbackId"], []) && (input.feedbackId === undefined || typeof input.feedbackId === "number" && Number.isSafeInteger(input.feedbackId) && input.feedbackId > 0) },
  "agent_approvals.read": { operation: "query", path: "/governance/agent-approvals", valid: (input) => keys(input, []) },
  "agent_approvals.change": { operation: "commit", path: "/governance/agent-approvals-change", valid: (input) => keys(input, ["toolkitId", "on"]) && text(input.toolkitId, 128) && typeof input.on === "boolean" },
  /* Setup from a browser tab or a program: each reads its own ask and asks; the window answers (browser-access.ts). */
  "browser_access.read": { operation: "query", path: "/governance/browser-access", valid: (input) => keys(input, ["askId"], []) && (input.askId === undefined || text(input.askId, 64)) },
  "browser_access.change": { operation: "commit", path: "/governance/browser-access-change", valid: (input) => input.op === "ask" ? keys(input, ["op", "useEnvKeys", "delegation"], ["op"]) && (input.useEnvKeys === undefined || typeof input.useEnvKeys === "boolean") && (input.delegation === undefined || input.useEnvKeys === undefined && delegationAsked(input.delegation)) : (input.op === "approve" || input.op === "decline") && keys(input, ["op", "askId"]) && text(input.askId, 64) },
  /* Logins: the vault's state, its lifecycle and which logins run without asking (logins-commands.ts). */
  "logins.read": { operation: "query", path: "/governance/logins", valid: (input) => keys(input, []) },
  "logins.change": { operation: "commit", path: "/governance/logins-change", valid: (input) => input.op === "create" || input.op === "lock" || input.op === "unlock" ? keys(input, ["op"])
    : input.op === "import" ? keys(input, ["op", "path"]) && text(input.path, 4096)
    : input.op === "find" || input.op === "export_cancel" ? keys(input, ["op"])
    : input.op === "import_sources" ? keys(input, ["op", "ids", "primaryPassword"], ["op", "ids"]) && Array.isArray(input.ids) && input.ids.length >= 1 && input.ids.length <= 64 && input.ids.every((id) => text(id, 4096)) && (input.primaryPassword === undefined || text(input.primaryPassword, 1024))
    : input.op === "sync" ? keys(input, ["op", "id", "on"]) && text(input.id, 4096) && typeof input.on === "boolean"
    : input.op === "export" ? keys(input, ["op", "app"]) && (input.app === "passwords" || input.app === "chrome")
    : input.op === "always" || input.op === "ask" ? keys(input, ["op", "id"]) && typeof input.id === "string" && /^[0-9a-f]{32}$/.test(input.id)
    : input.op === "allow_all" && keys(input, ["op", "on"]) && typeof input.on === "boolean" },
  /* A harness's own questions for the person: one answer for each, or none to decline (harness-questions.ts). */
  "questions.answer": { operation: "commit", path: "/governance/questions-answer", valid: (input) => keys(input, ["id", "answers"], ["id"]) && typeof input.id === "string" && /^[0-9a-f]{32}$/.test(input.id)
    && (input.answers === undefined || Array.isArray(input.answers) && input.answers.length >= 1 && input.answers.length <= 8 && input.answers.every((answer) => text(answer, 4_000))) },
};
export const GOVERNANCE_ACTIONS = Object.keys(routes);
export const governanceOperation = (actionId: string): "query" | "commit" => routes[actionId]!.operation;

export const parseGovernanceAction = (actionId: string, operation: string, value: WireValue | undefined): GovernanceActionV1 | undefined => {
  const route = routes[actionId];
  return route !== undefined && route.operation === operation && isWireObject(value) && route.valid(value) ? { kind: "governance", path: route.path, input: value } : undefined;
};

const answer = (value: unknown): CommandResponse => ({ status: 200, body: JSON.stringify(value) });
const refused = (message: string): CommandResponse => ({ status: 422, body: JSON.stringify({ error: "governance_refused", message }) });
const needsWindow = (): CommandResponse => ({ status: 403, body: JSON.stringify({ error: "connect_window_required", message: "This gives less protection, so it needs the Connect window on your Mac." }) });

/**
 * Runs a governance route. The control action checked the input and that the
 * person asked; `window` says whether the ask came from the Connect window.
 * A change that gives less protection needs the window, as a looser Trust
 * choice does, since a harness can run the command line too.
 */
export const handleGovernance = async (path: string, raw: string, database: DatabaseSync | undefined): Promise<CommandResponse> => {
  if (database === undefined) return { status: 503, body: JSON.stringify({ error: "governance_unavailable" }) };
  let parsed: WireValue | undefined;
  try { parsed = parseWireValue(JSON.parse(raw)); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_governance_command" }) }; }
  if (!isWireObject(parsed) || !isWireObject(parsed.input)) return { status: 400, body: JSON.stringify({ error: "invalid_governance_command" }) };
  const input = parsed.input;
  const window = parsed.window === true;
  if (path === "/governance/input-rules") return answer({ schema: "InputRulesV1", rules: listInputRules(database) });
  if (path === "/governance/input-rules-change") {
    if (input.op === "remove") {
      const rule = listInputRules(database).find((item) => item.ruleId === input.ruleId);
      if (rule === undefined) return { status: 404, body: JSON.stringify({ error: "not_found", message: "That rule is not on this Mac." }) };
      if (rule.kind !== "allow_match" && !window) return needsWindow();
      removeInputRule(database, rule.ruleId);
    } else {
      if (input.kind === "allow_match" && !window) return needsWindow();
      const made = addInputRule(database, { connectionId: String(input.connectionId), operationKey: String(input.operationKey), field: String(input.field), kind: input.kind as InputRuleKindV1, value: String(input.value) });
      if ("refused" in made) return refused(made.refused);
    }
    projectionChanged(database);
    return answer({ schema: "InputRulesV1", rules: listInputRules(database) });
  }
  if (path === "/governance/questions-answer") {
    const answered = answerHarnessQuestion(String(input.id), Array.isArray(input.answers) ? input.answers.map(String) : undefined);
    if (answered === "not_waiting") return { status: 404, body: JSON.stringify({ error: "not_waiting", message: "That question no longer waits. It was answered, or the harness stopped waiting." }) };
    if (answered === "not_matching") return refused("Send one answer for each question.");
    return answer({ schema: "HarnessQuestionAnsweredV1", id: input.id, answered: input.answers !== undefined });
  }
  if (path === "/governance/feedback") return answer(listFeedback(database));
  if (path === "/governance/feedback-change") { removeFeedback(database, input.feedbackId as number | undefined); return answer(listFeedback(database)); }
  if (path === "/governance/agent-approvals") return answer(agentApprovals(database));
  if (path === "/governance/agent-approvals-change") {
    if (toolkitLabel(database, String(input.toolkitId)) === undefined) return { status: 404, body: JSON.stringify({ error: "not_found", message: "That Toolkit is not on this Mac." }) };
    if (input.on === true && !window) return needsWindow();
    if (input.on === true) database.prepare("INSERT INTO toolkit_agent_approvals (toolkit_id, turned_on_at) VALUES (?, ?) ON CONFLICT (toolkit_id) DO NOTHING").run(String(input.toolkitId), new Date().toISOString());
    else database.prepare("DELETE FROM toolkit_agent_approvals WHERE toolkit_id = ?").run(String(input.toolkitId));
    projectionChanged(database);
    return answer(agentApprovals(database));
  }
  return { status: 404, body: JSON.stringify({ error: "not_found" }) };
};

/* Toolkits whose harness's model may approve its own plain changes through resume. */
const agentApprovals = (database: DatabaseSync) => ({
  schema: "AgentApprovalsV1",
  about: "The model behind these Toolkits may approve its own plain changes. It can be told to by anything it reads, so this is the same as not asking for those changes. Deletes, your own ask rules, Enclavis chat and paired devices still ask you.",
  toolkits: (database.prepare("SELECT toolkit_id AS toolkitId, turned_on_at AS turnedOnAt FROM toolkit_agent_approvals ORDER BY turned_on_at, toolkit_id").all() as { toolkitId: string; turnedOnAt: string }[])
    .map(({ toolkitId, turnedOnAt }) => { const label = toolkitLabel(database, toolkitId); return { toolkitId, ...label ? { label } : {}, turnedOnAt }; }),
});

/** A Toolkit's label is its current generation's, while that one is active: "" for a deleted Toolkit, undefined when the Toolkit is not on this Mac. */
export const toolkitLabel = (database: DatabaseSync, toolkitId: string): string | undefined => {
  const current = database.prepare("SELECT label, lifecycle_state AS state FROM toolkit_generations WHERE toolkit_id = ? ORDER BY generation DESC LIMIT 1").get(toolkitId) as { label: string; state: string } | undefined;
  return current === undefined ? undefined : current.state === "active" ? current.label : "";
};
