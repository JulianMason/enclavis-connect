import { createHmac, timingSafeEqual } from "node:crypto";

/**
 * Optional hosted-ingress verifier for AgentCard. It deliberately receives raw
 * bytes and an ingress-owned secret: Connection records and local release do
 * not register endpoints, retain webhook secrets, or depend on a delivery.
 */
export type AgentCardWebhookVerificationV1 =
  | { readonly status: "accepted"; readonly eventId: string; readonly eventType: string; readonly created: number; readonly livemode: boolean; readonly raw: Uint8Array }
  | { readonly status: "rejected"; readonly reason: "signature_missing" | "signature_invalid" | "timestamp_invalid" | "timestamp_expired" | "envelope_invalid" | "duplicate" };

const eventId = (value: unknown): value is string => typeof value === "string" && /^evt_[A-Za-z0-9_-]{1,248}$/.test(value);
const headerParts = (header: string): { readonly timestamp: string; readonly signature: string } | undefined => {
  const parts = Object.fromEntries(header.split(",").map((part) => part.trim().split("=", 2)).filter(([name, value]) => (name === "t" || name === "v1") && value !== undefined));
  return /^\d{1,16}$/.test(parts.t ?? "") && /^[a-f0-9]{64}$/i.test(parts.v1 ?? "") ? { timestamp: parts.t!, signature: parts.v1! } : undefined;
};

/** The caller owns endpoint routing and durable event-id deduplication. */
export const verifyAgentCardWebhook = ({ raw, signature, endpointSecret, nowSeconds, seenEventIds, maximumAgeSeconds = 300 }: { readonly raw: Uint8Array; readonly signature: string | undefined; readonly endpointSecret: string; readonly nowSeconds: number; readonly seenEventIds: ReadonlySet<string>; readonly maximumAgeSeconds?: number }): AgentCardWebhookVerificationV1 => {
  if (signature === undefined) return { status: "rejected", reason: "signature_missing" };
  const parts = headerParts(signature);
  if (parts === undefined) return { status: "rejected", reason: "timestamp_invalid" };
  const timestamp = Number(parts.timestamp);
  if (!Number.isSafeInteger(timestamp) || Math.abs(nowSeconds - timestamp) > maximumAgeSeconds) return { status: "rejected", reason: "timestamp_expired" };
  const signed = Buffer.concat([Buffer.from(`${parts.timestamp}.`, "utf8"), Buffer.from(raw)]);
  const expected = createHmac("sha256", endpointSecret).update(signed).digest();
  const received = Buffer.from(parts.signature, "hex");
  if (received.length !== expected.length || !timingSafeEqual(received, expected)) return { status: "rejected", reason: "signature_invalid" };
  let envelope: unknown;
  try { envelope = JSON.parse(new TextDecoder().decode(raw)); } catch { return { status: "rejected", reason: "envelope_invalid" }; }
  if (typeof envelope !== "object" || envelope === null || Array.isArray(envelope)) return { status: "rejected", reason: "envelope_invalid" };
  const record = envelope as Record<string, unknown>;
  const created = record.created;
  if (!eventId(record.id) || typeof record.type !== "string" || record.type.length === 0 || typeof created !== "number" || !Number.isSafeInteger(created) || typeof record.livemode !== "boolean" || typeof record.data !== "object" || record.data === null || Array.isArray(record.data)) return { status: "rejected", reason: "envelope_invalid" };
  if (seenEventIds.has(record.id)) return { status: "rejected", reason: "duplicate" };
  return { status: "accepted", eventId: record.id, eventType: record.type, created, livemode: record.livemode, raw };
};
