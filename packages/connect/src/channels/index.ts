import type { ChannelDeliverySnapshotV1, OwnerConfirmationV1 } from "../contracts/types.js";

/** These values cross the private transport boundary only. They never contain a provider secret. */
export type ChannelProviderV1 = "imessage" | "telegram" | "whatsapp_business";
export type ChannelCapabilityV1 = "poll" | "verified_webhook" | "local_messages_database" | "messages_app_send";
export interface ChannelMessageV1 {
  readonly provider: ChannelProviderV1;
  readonly accountId: string;
  readonly conversationId: string;
  readonly senderId: string;
  readonly eventId: string;
  readonly text: string;
  readonly receivedAt: string;
}
export interface ChannelDeliveryReceiptV1 { readonly provider: ChannelProviderV1; readonly eventId: string; readonly status: "sent" | "failed" | "unknown"; readonly providerReceiptId?: string; readonly reason?: string }
export interface ChannelAdapterV1 {
  receive(input: { readonly cursor?: string; readonly verifiedWebhook?: Uint8Array }): Promise<readonly unknown[]>;
  normalize(event: unknown): ChannelMessageV1 | undefined;
  send(target: Pick<ChannelMessageV1, "accountId" | "conversationId">, message: string): Promise<ChannelDeliveryReceiptV1>;
  checkpoint(eventId: string): Promise<string | undefined>;
  capabilities(): readonly ChannelCapabilityV1[];
}
export interface ChannelBindingCommandV1 {
  readonly kind: "bind" | "revoke";
  readonly deliveryId?: string;
  readonly provider?: ChannelProviderV1;
  readonly connectionId?: string;
  readonly connectionGeneration?: number;
  readonly accountId?: string;
  readonly conversationId?: string;
  readonly senderId?: string;
  readonly agentId?: string;
  readonly allFanoutLimit?: number;
  readonly quietHours?: Readonly<{ readonly start: string; readonly end: string; readonly timeZone: string }>;
}
export type ChannelPlanV1 =
  | { readonly schema: "ChannelPlanV1"; readonly status: "ready"; readonly planId: string; readonly planDigest: string; readonly changes: readonly string[] }
  | { readonly schema: "ChannelPlanV1"; readonly status: "rejected"; readonly reason: string };
export type ChannelResultV1 =
  | { readonly schema: "ChannelResultV1"; readonly status: "applied" | "revoked"; readonly deliveryId: string }
  | { readonly schema: "ChannelResultV1"; readonly status: "rejected"; readonly reason: string };

/** Private C3 owner: transport adapters call it; Product Control observes it. */
export interface ChannelDelivery {
  snapshot(): Promise<ChannelDeliverySnapshotV1>;
  /** `session` names the owner session asking. Its newer plan for the same subject withdraws its older open one. */
  prepare(command: ChannelBindingCommandV1, session: string | undefined): Promise<ChannelPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<ChannelResultV1>;
  /** Hosted ingress supplies the raw bytes and signature; ChannelDelivery verifies before parsing. */
  receive(deliveryId: string, event: unknown, verifiedWebhook?: Uint8Array, webhookSignature?: string): Promise<ChannelDeliveryReceiptV1 | undefined>;
  recover(): Promise<void>;
  close(): Promise<void>;
}
