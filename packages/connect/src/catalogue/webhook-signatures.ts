import { createHmac, timingSafeEqual } from "node:crypto";

/** Who signs a trigger's calls. Generic is the Standard Webhooks scheme Connect's own address uses. */
export type WebhookProvider = "generic" | "github" | "linear" | "stripe" | "slack" | "google";
export const WEBHOOK_PROVIDERS: readonly WebhookProvider[] = ["generic", "github", "linear", "stripe", "slack", "google"];
/** A call that passed: the key the replay guard holds it by, and whether it runs the tool. */
export type Verified = { readonly key: string; readonly run: boolean };
/** Checks one call against the trigger's secret. A string is the plain reason it failed. */
export type Verify = (headers: Readonly<Record<string, string>>, rawBody: Buffer, secret: string, now: number) => Verified | string;

/** Standard Webhooks: `v1,base64(HMAC-SHA256(key, id.timestamp.body))`, the key being the bytes after `whsec_`. */
export const webhookSignature = (secret: string, id: string, timestamp: string, body: string | Buffer): string =>
  `v1,${createHmac("sha256", Buffer.from(secret.slice("whsec_".length), "base64")).update(`${id}.${timestamp}.`).update(body).digest("base64")}`;
const same = (given: string, expected: string): boolean => { const sent = Buffer.from(given); const wanted = Buffer.from(expected); return sent.length === wanted.length && timingSafeEqual(sent, wanted); };

const generic: Verify = (headers, rawBody, secret, now) => {
  const id = headers["webhook-id"] ?? ""; const timestamp = headers["webhook-timestamp"] ?? "";
  if (!/^[\w.:-]{1,128}$/.test(id) || !/^\d{1,12}$/.test(timestamp)) return "Send the webhook-id, webhook-timestamp and webhook-signature headers.";
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return "The webhook-timestamp is more than five minutes away from now.";
  const expected = webhookSignature(secret, id, timestamp, rawBody);
  return (headers["webhook-signature"] ?? "").split(" ").some((given) => same(given, expected)) ? { key: id, run: true } : "The signature does not match this trigger's secret.";
};

export const VERIFIERS: Readonly<Partial<Record<WebhookProvider, Verify>>> = { generic };
