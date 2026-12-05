import type { InputVerdictV1 } from "./input-rules.js";
import type { ResourceAddressV1, ToolkitCapabilityV1, ToolkitGenerationV1, ToolkitPolicyActionV1, ToolkitRuleV1 } from "../../contracts/types.js";

export interface ResolvedToolkitPolicyV1 {
  readonly schema: "ResolvedToolkitPolicyV1";
  readonly toolkitId: string;
  readonly toolkitGeneration: number;
  readonly action: ToolkitPolicyActionV1;
  readonly toolkitAction: ToolkitPolicyActionV1;
  readonly sourceMinimum: ToolkitPolicyActionV1;
  readonly requiredCapability?: ToolkitCapabilityV1;
  readonly matchedRuleId?: string;
  readonly specificity: number;
  /** The caller's project keeps this tool from it: blocked whatever the Toolkit says. */
  readonly outsideProject?: true;
  /** What the owner's rules on this tool's input said, when they blocked or asked. */
  readonly inputReason?: string;
}
const restriction = (action: ToolkitPolicyActionV1): number => action === "block" ? 3 : action === "require_approval" ? 2 : 1;
const restrictive = (left: ToolkitPolicyActionV1, right: ToolkitPolicyActionV1): ToolkitPolicyActionV1 => restriction(left) >= restriction(right) ? left : right;
/** The owner's input rules only narrow here: a block blocks and an ask asks, whatever the Toolkit allowed. An allow is a trust choice, applied to the source minimum before this. */
export const withInputVerdict = (action: ToolkitPolicyActionV1, verdict: InputVerdictV1 | undefined): ToolkitPolicyActionV1 =>
  verdict?.effect === "block" ? "block" : verdict?.effect === "ask" ? restrictive(action, "require_approval") : action;
export const isMoreRestrictive = (next: ToolkitPolicyActionV1, previous: ToolkitPolicyActionV1): boolean => restriction(next) > restriction(previous);
const matches = (rule: ToolkitRuleV1, address: ResourceAddressV1): boolean => {
  const selector = rule.selector;
  if (selector.schema !== "ToolkitSelectorV1" || address.resourceKind !== "tool") return false;
  if (selector.authorityId !== undefined && selector.authorityId !== address.authorityId) return false;
  if (selector.connectionId !== undefined && selector.connectionId !== address.connectionId) return false;
  if (selector.resourceKind !== undefined && selector.resourceKind !== address.resourceKind) return false;
  if (selector.operationKey === undefined) return true;
  return selector.operationKey.kind === "exact" ? selector.operationKey.value === address.operationKey : address.operationKey.startsWith(selector.operationKey.value);
};
const specificity = (rule: ToolkitRuleV1): number => {
  const selector = rule.selector;
  if (selector.connectionId !== undefined && selector.operationKey?.kind === "exact") return 4;
  if (selector.connectionId !== undefined && selector.operationKey?.kind === "prefix") return 3;
  if (selector.connectionId !== undefined || selector.operationKey !== undefined || selector.resourceKind !== undefined) return 2;
  return selector.authorityId === undefined ? 0 : 1;
};
const later = (left: ToolkitRuleV1, right: ToolkitRuleV1): ToolkitRuleV1 => left.position !== right.position ? left.position > right.position ? left : right : left.ruleId.localeCompare(right.ruleId) >= 0 ? left : right;
/** Project scope only narrows: a tool outside the caller's project is blocked, and inside it the Toolkit decides as before. */
export const resolveToolkitPolicy = (toolkit: ToolkitGenerationV1, address: ResourceAddressV1, sourceMinimum: ToolkitPolicyActionV1, requiredCapability?: ToolkitCapabilityV1, outsideProject = false, inputVerdict?: InputVerdictV1): ResolvedToolkitPolicyV1 => {
  const candidates = toolkit.lifecycleState === "active" ? toolkit.rules.filter((rule) => matches(rule, address)) : [];
  const selected = candidates.reduce<ToolkitRuleV1 | undefined>((best, candidate) => {
    if (best === undefined) return candidate;
    const candidateSpecificity = specificity(candidate); const bestSpecificity = specificity(best);
    return candidateSpecificity === bestSpecificity ? later(best, candidate) : candidateSpecificity > bestSpecificity ? candidate : best;
  }, undefined);
  const toolkitAction = toolkit.lifecycleState === "active" ? selected?.action ?? toolkit.defaultAction : "block";
  const action = outsideProject || requiredCapability !== undefined && !toolkit.capabilities.includes(requiredCapability) ? "block" : withInputVerdict(restrictive(toolkitAction, sourceMinimum), inputVerdict);
  return { schema: "ResolvedToolkitPolicyV1", toolkitId: toolkit.toolkitId, toolkitGeneration: toolkit.generation, action, toolkitAction, sourceMinimum, ...(requiredCapability === undefined ? {} : { requiredCapability }), ...(selected === undefined ? {} : { matchedRuleId: selected.ruleId }), specificity: selected === undefined ? 0 : specificity(selected), ...(outsideProject ? { outsideProject: true as const } : {}), ...(inputVerdict === undefined || inputVerdict.effect === "allow" ? {} : { inputReason: inputVerdict.reason }) };
};
