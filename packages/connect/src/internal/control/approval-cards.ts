import { startedBy, startedByWords, trialFor } from "../persistence/trial-store.js";
import type { DatabaseSync } from "node:sqlite";
import type { ApprovalCardV1, ApprovalRuleV1, PendingInvocationApprovalV1 } from "../../contracts/types.js";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { enclavisChatAgentId, enclavisChatDisplayName } from "../agents/enclavis-chat-caller.js";
import { externalMcpAgentId, externalMcpDisplayName } from "../agents/external-mcp-client.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";
import { isDestructiveToolRecipe, policyForToolRecipe } from "../catalogue/tool-policy.js";
import { allowEndedByChange, forgetApprovalRule, listApprovalRules } from "../persistence/approval-rule-store.js";
import { builtToolRecipe, findBuiltTool, isBuiltToolsConnection } from "../persistence/built-tool-store.js";
import { frozenInvocation } from "../persistence/invocation-store.js";
import { HARNESS_TOOL_SCHEMA, harnessToolCard } from "../agents/harness-tool-gate.js";
import { frozenInputReason, frozenLoginBinding } from "../../catalogue/frozen-policy.js";
import { listCatalogueTools, listToolConnections } from "../persistence/tool-connection-store.js";
import { trustAmount } from "../trust/trust-settings.js";

const secretKey = /pass(word)?|secret|token|api[_ -]?key|auth|credential|private[_ -]?key|cookie|session/i;
const secretValue = /^(sk-|ghp_|gho_|github_pat_|xox[abpr]-|eyJ)|^[A-Za-z0-9_\-+/=]{40,}$/;
const longestValue = 4_000;

const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const parsed = (text: string | null | undefined): unknown => { try { return text == null ? undefined : JSON.parse(text) as unknown; } catch { return undefined; } };
const humanised = (key: string): string => {
  const words = key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").trim().toLowerCase();
  return words.length === 0 ? key : words[0]!.toUpperCase() + words.slice(1);
};
const shown = (key: string, value: unknown): string => {
  const text = typeof value === "string" ? value : Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null) ? value.join(", ") : JSON.stringify(value) ?? "";
  if (secretKey.test(key) || secretValue.test(text.trim())) return "••••••••";
  return text.length > longestValue ? `${text.slice(0, longestValue)}…` : text;
};

/* Each argument in schema order, with its schema title. An object argument opens into its own fields, so a request body reads as fields too. */
const fieldsOf = (schema: Record<string, unknown> | undefined, input: Record<string, unknown>, parent?: string): { label: string; value: string }[] => {
  const properties = record(schema?.properties) ?? {};
  const keys = [...Object.keys(properties).filter((key) => key in input), ...Object.keys(input).filter((key) => !(key in properties))];
  return keys.flatMap((key) => {
    const title = record(properties[key])?.title;
    const own = typeof title === "string" && title.length > 0 ? title : humanised(key);
    const label = parent === undefined ? own : `${parent} ${own.toLowerCase()}`;
    const inner = record(input[key]);
    if (inner !== undefined && parent === undefined && !secretKey.test(key)) return fieldsOf(record(properties[key]), inner, /^(body|request ?body)$/i.test(key) ? undefined : label);
    return [{ label, value: shown(key, input[key]) }];
  });
};

/** Names a tool and its connection the way the owner sees them in Connect. */
const namer = (database: DatabaseSync) => {
  const tools = listCatalogueTools(database);
  const rows = listToolConnections(database);
  const connections = new Map(rows.map((row) => [row.connectionId, row.label]));
  const built = new Set(rows.filter(isBuiltToolsConnection).map((row) => row.connectionId));
  return {
    tool: (connectionId: string, operationKey: string) => tools.find((row) => row.connectionId === connectionId && row.operationKey === operationKey),
    connection: (connectionId: string) => connections.get(connectionId),
    /* A built tool is the tool, and the services it sends to are where the call goes. Built tools itself is only where it is filed. */
    built: (connectionId: string, recipe: string | undefined) => {
      const pinned = built.has(connectionId) ? builtToolRecipe(recipe) : undefined;
      const tool = pinned === undefined ? undefined : findBuiltTool(database, pinned.name, pinned.version);
      return tool === undefined ? undefined : { version: tool.version, sendsTo: tool.connections.map((use) => connections.get(use.connectionId) ?? "Removed connection").join(", ") };
    },
  };
};

const agentOf = (database: DatabaseSync, attachmentId: string): string | undefined =>
  (database.prepare("SELECT agent_id FROM attachments WHERE attachment_id = ?").get(attachmentId) as { agent_id: string } | undefined)?.agent_id;
const harnessOf = (database: DatabaseSync, agentId: string | undefined): string => {
  if (agentId === externalMcpAgentId) return externalMcpDisplayName;
  if (agentId === enclavisChatAgentId) return enclavisChatDisplayName;
  return (agentId === undefined ? undefined : agentDisplayName(agentId) ?? signedInAppName(database, agentId)) ?? "A harness";
};

// A notification cannot show program code, a bound login and site or the exact version under review.
export const needsApprovalCard = (database: DatabaseSync, invocationId: string): boolean => {
  // The visible approval for a paused program is its child, which looks like an ordinary tool.
  if (database.prepare("SELECT 1 FROM invocations WHERE invocation_id = ? AND parent_invocation_id IS NOT NULL").get(invocationId)) return true;
  const frozen = frozenInvocation(database, invocationId);
  const schema = frozen && record(parsed(frozen.resource_address))?.schema;
  return !frozen || (schema !== HARNESS_TOOL_SCHEMA && schema !== "ResourceAddressV1") || frozenLoginBinding(frozen.policy_context) !== undefined || trialFor(database, frozen.client_request_id, frozen.attachment_id) !== undefined;
};

/** Builds the card for each local approval from the frozen call: who asks, which tool, and each argument as label and value. */
export const withApprovalCards = (database: DatabaseSync, approvals: readonly PendingInvocationApprovalV1[]): readonly PendingInvocationApprovalV1[] => {
  if (approvals.length === 0) return approvals;
  const names = namer(database);
  return approvals.map((approval) => {
    const frozen = frozenInvocation(database, approval.invocationId);
    if (frozen === undefined) return approval;
    const agentId = agentOf(database, frozen.attachment_id);
    const harness = harnessOf(database, agentId);
    const address = record(parsed(frozen.resource_address));
    if (address?.schema === HARNESS_TOOL_SCHEMA) return { ...approval, card: harnessToolCard(address, harness, frozen.request_inline) };
    if (address?.schema !== "ResourceAddressV1" || typeof address.connectionId !== "string" || typeof address.operationKey !== "string") {
      const card: ApprovalCardV1 = { harness, tool: "Program", fields: frozen.request_inline === null ? [] : [{ label: "Code", value: shown("code", frozen.request_inline) }], remember: false, sends: true };
      return { ...approval, card };
    }
    const tool = names.tool(address.connectionId, address.operationKey);
    const started = startedBy(database, approval.invocationId);
    // A use of a saved login shows what was checked before the ask: which login, to which site, how. It never offers Always allow for the tool.
    const login = frozenLoginBinding(frozen.policy_context);
    const fields = [...(started === undefined ? [] : [{ label: "Started by", value: startedByWords[started] }]), ...(login === undefined ? fieldsOf(record(parsed(tool?.inputSchema)), record(parsed(frozen.request_inline)) ?? {}) : [{ label: "Login", value: login.title }, { label: "Site", value: login.origin }, { label: "Method", value: login.method }])];
    const built = names.built(address.connectionId, tool?.deliveryRecipe);
    const connection = built === undefined ? names.connection(address.connectionId) : undefined;
    const label = tool?.label ?? humanised(address.operationKey);
    const where = names.connection(address.connectionId);
    // A rule on this input asks every time, so the card offers no Always allow for it.
    const reason = frozenInputReason(frozen.policy_context) ?? (login === undefined ? undefined : `It sends your login ${login.title} to ${login.origin}.`);
    const changed = agentId !== undefined && allowEndedByChange(database, agentId, address.connectionId, address.operationKey) ? "This tool changed since you chose Always allow, so it asks again." : undefined;
    const access = agentId === undefined || where === undefined ? {} : { access: { agentId, connection: where } };
    const remember = agentId !== undefined && tool !== undefined && reason === undefined && trialFor(database, frozen.client_request_id, frozen.attachment_id) === undefined;
    const card: ApprovalCardV1 = { harness, ...access, tool: built === undefined ? label : `${label}, built tool version ${built.version}`, ...(connection === undefined ? {} : { connection }), ...(built === undefined ? {} : { sendsTo: built.sendsTo }), fields, remember, ...(reason !== undefined ? { reason } : remember && changed ? { reason: changed } : {}), sends: policyForToolRecipe(tool?.deliveryRecipe) !== "allow", ...(isDestructiveToolRecipe(tool?.deliveryRecipe) ? { destructive: true as const } : {}) };
    return { ...approval, card };
  });
};

/** Every "Always allow" still in force, named for the harness detail, with when it ends if its harness's Always allow lasts a set time. */
export const approvalRulesShown = (database: DatabaseSync): readonly ApprovalRuleV1[] => {
  const rules = listApprovalRules(database);
  if (rules.length === 0) return [];
  const names = namer(database);
  return rules.flatMap((rule) => {
    // The same sum a call checks, so a rule shown as Always allow is one a call honours.
    const lifetime = trustAmount(database, "always_allow_lifetime", { agentId: rule.agentId });
    const endsAt = lifetime === undefined ? undefined : new Date(Date.parse(rule.createdAt) + lifetime).toISOString();
    // An Always allow that ended is gone, not kept out of sight.
    if (endsAt !== undefined && endsAt <= new Date().toISOString()) { forgetApprovalRule(database, rule.ruleId); return []; }
    const connection = names.connection(rule.connectionId);
    return [{ ruleId: rule.ruleId, agentId: rule.agentId, connectionId: rule.connectionId, operationKey: rule.operationKey, tool: names.tool(rule.connectionId, rule.operationKey)?.label ?? humanised(rule.operationKey), ...(connection === undefined ? {} : { connection }), ...(endsAt === undefined ? {} : { endsAt }) }];
  });
};
