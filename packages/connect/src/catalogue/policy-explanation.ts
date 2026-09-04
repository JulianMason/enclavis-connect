import type { ResourceAddressV1, ToolkitCapabilityV1, ToolkitPolicyActionV1, ToolkitRuleV1 } from "../contracts/types.js";
import { isWireObject, isWireNumber, isWireText, type WireObject, type WireValue } from "../internal/agents/wire-value.js";

export interface PolicyExplanationQueryV1 {
  readonly agentId: string;
  readonly address: ResourceAddressV1;
  readonly catalogueRevision: number;
}

export interface PolicyExplanationMatchedRuleV1 {
  readonly ruleId: string;
  readonly action: ToolkitPolicyActionV1;
  readonly selector: ToolkitRuleV1["selector"];
}

export interface PolicyExplanationAvailableV1 {
  readonly schema: "PolicyExplanationV1";
  readonly status: "available";
  readonly agentId: string;
  readonly attachmentId: string;
  readonly attachmentGeneration: number;
  readonly catalogueRevision: number;
  readonly address: ResourceAddressV1;
  readonly sourceLabel?: string;
  readonly operationKey: string;
  readonly operationLabel: string;
  readonly operationDescription: string;
  readonly toolkitId: string;
  readonly toolkitGeneration: number;
  readonly toolkitLabel: string;
  readonly visible: boolean;
  readonly action: ToolkitPolicyActionV1;
  readonly toolkitAction: ToolkitPolicyActionV1;
  readonly sourceMinimum: ToolkitPolicyActionV1;
  readonly effectiveReason: "toolkit" | "source_minimum" | "missing_capability" | "toolkit_and_source";
  readonly policySource: "toolkit_default" | "matched_rule";
  readonly matchedRule?: PolicyExplanationMatchedRuleV1;
  readonly requiredCapability?: ToolkitCapabilityV1;
  readonly capabilityIncluded?: boolean;
}

export type PolicyExplanationFailureReasonV1 = "stale_catalogue" | "unknown_address" | "unattached_agent" | "missing_toolkit" | "missing_operation";

export interface PolicyExplanationFailedV1 {
  readonly schema: "PolicyExplanationV1";
  readonly status: "failed";
  readonly agentId: string;
  readonly catalogueRevision: number;
  readonly address: ResourceAddressV1;
  readonly reason: PolicyExplanationFailureReasonV1;
  readonly message: string;
}

export type PolicyExplanationV1 = PolicyExplanationAvailableV1 | PolicyExplanationFailedV1;

const exact = (value: WireObject, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));
const identifier = (value: WireValue | undefined, maximum = 256): value is string => isWireText(value) && value.length > 0 && value.length <= maximum;
const safeGeneration = (value: WireValue | undefined): value is number => isWireNumber(value) && Number.isSafeInteger(value) && value >= 1;
const safeRevision = (value: WireValue | undefined): value is number => isWireNumber(value) && Number.isSafeInteger(value) && value >= 0;

/** Canonical Product Control parser; no unknown or agent-only fields cross this seam. */
export const parsePolicyExplanationQuery = (value: WireValue | undefined): PolicyExplanationQueryV1 | undefined => {
  if (!isWireObject(value) || !exact(value, ["agentId", "address", "catalogueRevision"]) || !identifier(value.agentId) || !safeRevision(value.catalogueRevision) || !isWireObject(value.address)) return undefined;
  const address = value.address;
  if (!exact(address, ["schema", "authorityId", "connectionId", "connectionGeneration", "resourceKind", "operationKey"])
    || address.schema !== "ResourceAddressV1"
    || (address.authorityId !== "local" && address.authorityId !== "enclavis")
    || !identifier(address.connectionId)
    || !safeGeneration(address.connectionGeneration)
    || (address.resourceKind !== "model" && address.resourceKind !== "tool")
    || !identifier(address.operationKey, 512)) return undefined;
  return {
    agentId: value.agentId,
    catalogueRevision: Number(value.catalogueRevision),
    address: {
      schema: "ResourceAddressV1",
      authorityId: address.authorityId,
      connectionId: address.connectionId,
      connectionGeneration: Number(address.connectionGeneration),
      resourceKind: address.resourceKind,
      operationKey: address.operationKey,
    },
  };
};
