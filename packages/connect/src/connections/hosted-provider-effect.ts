import type { ContractJsonObjectV1 } from "../contracts/types.js";
import type { ToolCallResult } from "../internal/upstream/mcp-client.js";

/**
 * The only provider result an adapter may add to an otherwise opaque tool
 * delivery. It is deliberately receipt-shaped: credentials, payment data,
 * addresses, cart lines and provider payloads never cross this boundary.
 */
export interface HostedProviderEffectV1 {
  readonly schema: "HostedProviderEffectV1";
  readonly providerContractDigest: string;
  readonly conversationId: string;
  readonly cartHash: string;
  readonly amountMinor: number;
  readonly currency: string;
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

export type ProtocolInvocationResultV1 = ToolCallResult | TrustedHostedProviderResultV1;

export interface HostedProviderReconciliationRequestV1 {
  readonly invocationId: string;
  readonly effect: HostedProviderEffectV1;
}

export type HostedProviderReconciliationResultV1 =
  | { readonly outcome: "completed"; readonly result: ContractJsonObjectV1; readonly effect: HostedProviderEffectV1 }
  | { readonly outcome: "failed"; readonly message: string; readonly effect: HostedProviderEffectV1 }
  | { readonly outcome: "uncertain"; readonly message: string; readonly effect: HostedProviderEffectV1 };
