import { createHash, createHmac, timingSafeEqual } from "node:crypto";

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

const MISMATCH = "The signature does not match this trigger's secret.";

const generic: Verify = (headers, rawBody, secret, now) => {
  const id = headers["webhook-id"] ?? ""; const timestamp = headers["webhook-timestamp"] ?? "";
  if (!/^[\w.:-]{1,128}$/.test(id) || !/^\d{1,12}$/.test(timestamp)) return "Send the webhook-id, webhook-timestamp and webhook-signature headers.";
  if (Math.abs(now / 1000 - Number(timestamp)) > 300) return "The webhook-timestamp is more than five minutes away from now.";
  const expected = webhookSignature(secret, id, timestamp, rawBody);
  return (headers["webhook-signature"] ?? "").split(" ").some((given) => same(given, expected)) ? { key: id, run: true } : MISMATCH;
};

const hmacHex = (key: string, ...parts: (string | Buffer)[]): string => parts.reduce((mac, part) => mac.update(part), createHmac("sha256", key)).digest("hex");
const digest = (rawBody: Buffer): string => createHash("sha256").update(rawBody).digest("hex");
const FAR = "The signed time is too far from now.";
const within = (seconds: string, now: number, most: number): boolean => /^\d{1,12}$/.test(seconds) && Math.abs(now / 1000 - Number(seconds)) <= most;

/*
 * Replay keys. GitHub, Linear, Stripe and Slack sign no id Connect can trust,
 * so a call is known by its body digest and signed time: the same call sent
 * again within a day is seen, and a later one fails the time check. GitHub
 * signs no time, so its key is the digest alone, and Google's key is its
 * channel and message number. With no signed time a copy never gets too old,
 * so the replay guard keeps those two keys for as long as the trigger lives.
 */
const github: Verify = (headers, rawBody, secret) => {
  if (!same(headers["x-hub-signature-256"] ?? "", `sha256=${hmacHex(secret, rawBody)}`)) return MISMATCH;
  // GitHub's ping when the hook is made says only that the address works.
  return { key: `github:${digest(rawBody)}`, run: headers["x-github-event"] !== "ping" };
};
const linear: Verify = (headers, rawBody, secret, now) => {
  if (!same(headers["linear-signature"] ?? "", hmacHex(secret, rawBody))) return MISMATCH;
  let sent: unknown;
  try { sent = (JSON.parse(rawBody.toString("utf8")) as { webhookTimestamp?: unknown }).webhookTimestamp; } catch { sent = undefined; }
  if (typeof sent !== "number" || !Number.isSafeInteger(sent) || Math.abs(now - sent) > 60_000) return FAR;
  return { key: `linear:${digest(rawBody)}:${sent}`, run: true };
};
const stripe: Verify = (headers, rawBody, secret, now) => {
  const parts = (headers["stripe-signature"] ?? "").split(",").map((part) => part.trim().split("="));
  const time = parts.find(([name]) => name === "t")?.[1] ?? "";
  if (!within(time, now, 300)) return FAR;
  const expected = hmacHex(secret, `${time}.`, rawBody);
  return parts.some(([name, value]) => name === "v1" && same(value ?? "", expected)) ? { key: `stripe:${digest(rawBody)}:${time}`, run: true } : MISMATCH;
};
const slack: Verify = (headers, rawBody, secret, now) => {
  const time = headers["x-slack-request-timestamp"] ?? "";
  if (!within(time, now, 300)) return FAR;
  if (!same(headers["x-slack-signature"] ?? "", `v0=${hmacHex(secret, `v0:${time}:`, rawBody)}`)) return MISMATCH;
  // Enclavis answers Slack's url_verification on an address made for Slack; one that still reaches this Mac runs nothing.
  let type: unknown;
  try { type = (JSON.parse(rawBody.toString("utf8")) as { type?: unknown }).type; } catch { type = undefined; }
  return { key: `slack:${digest(rawBody)}:${time}`, run: type !== "url_verification" };
};
const google: Verify = (headers, _rawBody, secret) => {
  const channel = headers["x-goog-channel-id"] ?? ""; const message = headers["x-goog-message-number"] ?? "";
  if (!/^[\w.:@-]{1,64}$/.test(channel) || !/^\d{1,20}$/.test(message)) return "Send the x-goog-channel-id and x-goog-message-number headers.";
  if (!same(headers["x-goog-channel-token"] ?? "", secret)) return "The channel token does not match this trigger's secret.";
  // sync says only that the watch began.
  return { key: `google:${channel}:${message}`, run: headers["x-goog-resource-state"] !== "sync" };
};

export const VERIFIERS: Readonly<Record<WebhookProvider, Verify>> = { generic, github, linear, stripe, slack, google };
