import type { ToolkitCapabilityV1, ToolkitCommandV1, ToolkitPolicyActionV1, ToolkitRuleV1, ToolkitSelectorV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { Toolkits } from "../../toolkits/index.js";
import type { CommandResponse } from "./connection-commands.js";

type ToolkitControlValue = null | boolean | number | string | readonly ToolkitControlValue[] | ToolkitControlObject;
interface ToolkitControlObject { readonly [field: string]: ToolkitControlValue | undefined }
interface DecodedSelector {
  schema: "ToolkitSelectorV1";
  authorityId?: "local" | "enclavis";
  connectionId?: string;
  resourceKind?: "tool";
  operationKey?: { readonly kind: "exact" | "prefix"; readonly value: string };
}
type CommandBody = Parameters<typeof JSON.stringify>[0];

/** The shared, narrow transport boundary for named Toolkit generations. */
const json = (status: number, value: CommandBody): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const invalid = (error: string): CommandResponse => json(400, { error });
const controlObject = (value: ToolkitControlValue | undefined): ToolkitControlObject | undefined => {
  if (value === null || Object.prototype.toString.call(value) !== "[object Object]") return undefined;
  // SAFETY: JSON parser output is accepted only when it is a plain control object.
  return value as ToolkitControlObject;
};
const controlText = (value: ToolkitControlValue | undefined): string | undefined =>
  Object.prototype.toString.call(value) === "[object String]" ? String(value) : undefined;
const action = (value: ToolkitControlValue | undefined): value is ToolkitPolicyActionV1 => value === "allow" || value === "require_approval" || value === "block";
const capability = (value: ToolkitControlValue | undefined): value is ToolkitCapabilityV1 => value === "financial";
const positiveInteger = (value: ToolkitControlValue | undefined): value is number => Number.isSafeInteger(value) && Number(value) > 0;

const parseSelector = (value: ToolkitControlValue | undefined): ToolkitSelectorV1 | undefined => {
  const source = controlObject(value);
  if (source === undefined || source.schema !== "ToolkitSelectorV1") return undefined;
  if (source.authorityId !== undefined && source.authorityId !== "local" && source.authorityId !== "enclavis") return undefined;
  const connectionId = controlText(source.connectionId);
  if (source.connectionId !== undefined && connectionId === undefined) return undefined;
  if (source.resourceKind !== undefined && source.resourceKind !== "tool") return undefined;
  const selector: DecodedSelector = { schema: "ToolkitSelectorV1" };
  if (source.authorityId !== undefined) selector.authorityId = source.authorityId;
  if (connectionId !== undefined) selector.connectionId = connectionId;
  if (source.resourceKind !== undefined) selector.resourceKind = source.resourceKind;
  if (source.operationKey === undefined) return selector;
  const operationKey = controlObject(source.operationKey);
  if (operationKey === undefined) return undefined;
  const keyValue = controlText(operationKey.value);
  if (keyValue === undefined || (operationKey.kind !== "exact" && operationKey.kind !== "prefix")) return undefined;
  selector.operationKey = { kind: operationKey.kind, value: keyValue };
  return selector;
};

const parseRule = (value: ToolkitControlValue | undefined): ToolkitRuleV1 | undefined => {
  const source = controlObject(value);
  const ruleId = source === undefined ? undefined : controlText(source.ruleId);
  if (source === undefined || ruleId === undefined || !Number.isSafeInteger(source.position) || !action(source.action)) return undefined;
  const selector = parseSelector(source.selector);
  return selector === undefined ? undefined : { ruleId, position: Number(source.position), selector, action: source.action };
};

/**
 * Reads a closed Toolkit command from untrusted JSON.
 *
 * The transport copies only the fields that belong to the command. The owner
 * remains the single authority for limits, identifiers, generations and state.
 */
export const parseToolkitCommand = (value: unknown): ToolkitCommandV1 | undefined => {
  // SAFETY: the parser accepts only JSON control values; controlObject performs the plain-object boundary check.
  const source = controlObject(value as ToolkitControlValue | undefined);
  if (source === undefined) return undefined;
  const toolkitId = controlText(source.toolkitId);
  if (source.kind === "delete") return toolkitId !== undefined && positiveInteger(source.generation)
    ? { kind: "delete", toolkitId, generation: Number(source.generation) }
    : undefined;
  const slug = controlText(source.slug);
  const label = controlText(source.label);
  if ((source.kind !== "create" && source.kind !== "update") || slug === undefined || label === undefined || !action(source.defaultAction) || !Array.isArray(source.rules)) return undefined;
  const capabilities = source.capabilities === undefined ? [] : Array.isArray(source.capabilities) && source.capabilities.every(capability) ? [...source.capabilities] : undefined;
  if (capabilities === undefined || new Set(capabilities).size !== capabilities.length) return undefined;
  const rules = source.rules.map(parseRule);
  if (rules.some((rule) => rule === undefined)) return undefined;
  const parsedRules: ToolkitRuleV1[] = [];
  for (const rule of rules) if (rule !== undefined) parsedRules.push(rule);
  if (source.kind === "create") return { kind: "create", slug, label, defaultAction: source.defaultAction, capabilities, rules: parsedRules };
  return toolkitId !== undefined && positiveInteger(source.generation)
    ? { kind: "update", toolkitId, generation: Number(source.generation), slug, label, defaultAction: source.defaultAction, capabilities, rules: parsedRules }
    : undefined;
};

const parsed = (raw: string): ToolkitControlValue | undefined => {
  try { return JSON.parse(raw); } catch { return undefined; }
};

export const handleToolkitPrepare = async (toolkits: Toolkits, raw: string, session: string | undefined): Promise<CommandResponse> => {
  const command = parseToolkitCommand(parsed(raw));
  return command === undefined ? invalid("invalid_toolkit_command") : json(200, await toolkits.prepare(command, session));
};

/** Applies the exact Toolkit plan the owner saw, from a named owner surface. */
export const handleToolkitApply = async (toolkits: Toolkits, raw: string, confirmationContext: string): Promise<CommandResponse> => {
  const value = parsed(raw);
  const confirmation = controlObject(value);
  const planId = confirmation === undefined ? undefined : controlText(confirmation.planId);
  const planDigest = confirmation === undefined ? undefined : controlText(confirmation.planDigest);
  if (confirmation === undefined || planId === undefined || planDigest === undefined || (confirmation.decision !== "approve" && confirmation.decision !== "deny")) return invalid("invalid_owner_confirmation");
  const approved = createOwnerConfirmation({ planId, planDigest, decision: confirmation.decision, confirmationContext, confirmedAt: new Date().toISOString() });
  return json(200, await toolkits.apply(planId, approved));
};
