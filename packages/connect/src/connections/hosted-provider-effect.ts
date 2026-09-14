import type { ContractJsonObjectV1 } from "../contracts/types.js";
import { isWireNumber, isWireObject, isWireText, parseWireValue, type WireValue } from "../internal/agents/wire-value.js";
import type { ToolCallResult } from "../internal/upstream/mcp-client.js";

/**
 * The only provider result an adapter may add to an otherwise opaque tool
 * delivery. It is deliberately receipt-shaped: credentials, payment data,
 * addresses, cart lines and provider payloads never cross this boundary.
 */
export interface HostedProviderEffectV1 {
  readonly schema: "HostedProviderEffectV1";
  readonly provider: "agentcard";
  readonly providerContractDigest: string;
  readonly conversationId: string;
  readonly cartHash: string;
  readonly amountMinor: number;
  readonly currency?: string;
  readonly status: "instruction" | "approval_pending" | "confirmed" | "effect_unknown" | "succeeded" | "failed";
  readonly orderId?: string;
  readonly chargeStatus?: string;
  readonly reconciliationReference?: string;
}

export interface TrustedHostedProviderResultV1 {
  readonly outcome: "trusted_hosted";
  readonly answer: ToolCallResult;
  readonly effect: HostedProviderEffectV1;
}

/** Raw JSON crosses from an explicitly admitted provider adapter only. */
export interface HostedProviderAdapterResultV1 {
  readonly outcome: "trusted_hosted";
  readonly answer: ToolCallResult;
  readonly effect: WireValue;
}

export type ProtocolInvocationResultV1 = ToolCallResult | TrustedHostedProviderResultV1;
export type ProtocolAdapterInvocationResultV1 = ToolCallResult | HostedProviderAdapterResultV1;

export interface HostedProviderReconciliationRequestV1 {
  readonly invocationId: string;
  readonly effect: HostedProviderEffectV1;
}

export type HostedProviderReconciliationResultV1 =
  | { readonly outcome: "completed"; readonly result: ContractJsonObjectV1; readonly effect: HostedProviderEffectV1 }
  | { readonly outcome: "failed"; readonly message: string; readonly effect: HostedProviderEffectV1 }
  | { readonly outcome: "uncertain"; readonly message: string; readonly effect: HostedProviderEffectV1 };

export type HostedProviderReconciliationAvailabilityV1 = HostedProviderReconciliationResultV1 | { readonly outcome: "unavailable"; readonly reason: "reconciler_unavailable" | "invalid_receipt" };
export type HostedProviderSettlementV1 = "completed" | "failed" | "effect_unknown";

/** One status mapping is shared by initial delivery and durable reconciliation. */
/** Only an unresolved confirmation needs replay-safe provider reconciliation. */
export const hostedProviderSettlement = (effect: HostedProviderEffectV1): HostedProviderSettlementV1 =>
  effect.status === "effect_unknown" || effect.status === "confirmed" ? "effect_unknown" : "completed";

const exact = (value: Readonly<Record<string, WireValue | undefined>>, names: readonly string[]): boolean => Object.keys(value).every((name) => names.includes(name));
const digest = (value: WireValue | undefined): value is string => isWireText(value) && /^[a-f0-9]{64}$/.test(value);
/** AgentCard's exact returned cart identity is currently a 16-hex token. */
const cartHash = (value: WireValue | undefined): value is string => isWireText(value) && /^[a-f0-9]{16}$/.test(value);
const text = (value: WireValue | undefined, maximum: number): value is string => isWireText(value) && value.length > 0 && value.length <= maximum;
const status = (value: WireValue | undefined): value is HostedProviderEffectV1["status"] => value === "instruction" || value === "approval_pending" || value === "confirmed" || value === "effect_unknown" || value === "succeeded" || value === "failed";

/** Decodes the sole receipt shape a trusted hosted adapter may persist. */
export const parseHostedProviderEffect = (raw: WireValue | undefined): HostedProviderEffectV1 | undefined => {
  if (!isWireObject(raw) || !exact(raw, ["schema", "provider", "providerContractDigest", "conversationId", "cartHash", "amountMinor", "currency", "status", "orderId", "chargeStatus", "reconciliationReference"]) || raw.schema !== "HostedProviderEffectV1" || raw.provider !== "agentcard" || !digest(raw.providerContractDigest) || !text(raw.conversationId, 256) || !cartHash(raw.cartHash) || !isWireNumber(raw.amountMinor) || !Number.isSafeInteger(raw.amountMinor) || raw.amountMinor < 0 || (raw.currency !== undefined && (!isWireText(raw.currency) || !/^[A-Z]{3}$/.test(raw.currency))) || !status(raw.status)) return undefined;
  if ((raw.orderId !== undefined && !text(raw.orderId, 256)) || (raw.chargeStatus !== undefined && !text(raw.chargeStatus, 128)) || (raw.reconciliationReference !== undefined && !text(raw.reconciliationReference, 256))) return undefined;
  if (raw.status === "confirmed" && raw.orderId === undefined) return undefined;
  const base = { schema: "HostedProviderEffectV1" as const, provider: "agentcard" as const, providerContractDigest: raw.providerContractDigest, conversationId: raw.conversationId, cartHash: raw.cartHash, amountMinor: raw.amountMinor, ...(raw.currency === undefined ? {} : { currency: raw.currency }), status: raw.status } satisfies HostedProviderEffectV1;
  if (raw.orderId === undefined && raw.chargeStatus === undefined && raw.reconciliationReference === undefined) return base;
  if (raw.orderId !== undefined && raw.chargeStatus === undefined && raw.reconciliationReference === undefined) return { ...base, orderId: raw.orderId };
  if (raw.orderId === undefined && raw.chargeStatus !== undefined && raw.reconciliationReference === undefined) return { ...base, chargeStatus: raw.chargeStatus };
  if (raw.orderId === undefined && raw.chargeStatus === undefined && raw.reconciliationReference !== undefined) return { ...base, reconciliationReference: raw.reconciliationReference };
  if (raw.orderId !== undefined && raw.chargeStatus !== undefined && raw.reconciliationReference === undefined) return { ...base, orderId: raw.orderId, chargeStatus: raw.chargeStatus };
  if (raw.orderId !== undefined && raw.chargeStatus === undefined && raw.reconciliationReference !== undefined) return { ...base, orderId: raw.orderId, reconciliationReference: raw.reconciliationReference };
  if (raw.orderId === undefined && raw.chargeStatus !== undefined && raw.reconciliationReference !== undefined) return { ...base, chargeStatus: raw.chargeStatus, reconciliationReference: raw.reconciliationReference };
  return { ...base, orderId: raw.orderId, chargeStatus: raw.chargeStatus, reconciliationReference: raw.reconciliationReference };
};

/** Decodes a persisted JSON receipt through the same strict adapter boundary. */
export const parseStoredHostedProviderEffect = (raw: string): HostedProviderEffectV1 | undefined => {
  try { return parseHostedProviderEffect(parseWireValue(JSON.parse(raw))); } catch { return undefined; }
};
