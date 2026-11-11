import { createHmac, timingSafeEqual } from "node:crypto";
import { execFile } from "node:child_process";
import { readLocalMessagesAfter } from "../internal/persistence/local-messages-reader.js";
import { sendOutbound } from "../internal/upstream/http-request.js";
import type { ChannelAdapterV1, ChannelDeliveryReceiptV1, ChannelMessageV1 } from "./index.js";

const text = (value: unknown, maximum = 4096): string | undefined => typeof value === "string" && value.length > 0 && value.length <= maximum ? value : undefined;
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const json = async (url: string, init?: { readonly method: "POST"; readonly headers: Readonly<Record<string, string>>; readonly body: string }): Promise<unknown> => {
  const response = await sendOutbound({ url, method: init?.method ?? "GET", ...(init === undefined ? {} : { headers: init.headers, body: init.body }), timeoutMs: 15_000, overallTimeoutMs: 30_000, maximumBytes: 4 * 1024 * 1024 });
  if (response.status < 200 || response.status > 299) throw new Error(`provider_http_${response.status}`);
  return JSON.parse(response.body);
};
const sendAppleScript = (script: string, args: readonly string[]): Promise<void> => new Promise((resolve, reject) => execFile("/usr/bin/osascript", ["-e", script, "--", ...args], { timeout: 15_000, maxBuffer: 16 * 1024 }, (error) => error === null ? resolve() : reject(new Error("messages_app_automation_denied"))));

/** Official Bot API long-poll adapter. The token is in memory only for this request. */
export const createTelegramAdapter = (token: string): ChannelAdapterV1 => ({
  receive: async ({ cursor }) => {
    const offset = cursor === undefined ? undefined : Number(cursor) + 1;
    if (offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) throw new Error("telegram_cursor_invalid");
    const query = new URLSearchParams({ timeout: "0", allowed_updates: JSON.stringify(["message"]) });
    if (offset !== undefined) query.set("offset", String(offset));
    const body = await json(`https://api.telegram.org/bot${token}/getUpdates?${query}`);
    const result = record(body);
    return Array.isArray(result?.result) ? result.result : [];
  },
  normalize: (event) => {
    const update = record(event); const message = record(update?.message); const chat = record(message?.chat); const sender = record(message?.from);
    const updateId = update?.update_id; const messageId = message?.message_id;
    const chatId = chat?.id; const senderId = sender?.id; const body = text(message?.text);
    if (!Number.isSafeInteger(updateId) || !Number.isSafeInteger(messageId) || (typeof chatId !== "number" && typeof chatId !== "string") || (typeof senderId !== "number" && typeof senderId !== "string") || body === undefined) return undefined;
    return { provider: "telegram", accountId: "bot", conversationId: String(chatId), senderId: String(senderId), eventId: String(updateId), text: body, receivedAt: new Date().toISOString() };
  },
  send: async (target, message) => {
    try {
      const body = await json(`https://api.telegram.org/bot${token}/sendMessage`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ chat_id: target.conversationId, text: message }) });
      const result = record(body); const sent = record(result?.result); const id = sent?.message_id;
      return { provider: "telegram", eventId: target.conversationId, status: "sent", ...(Number.isSafeInteger(id) ? { providerReceiptId: String(id) } : {}) };
    } catch (cause) { return { provider: "telegram", eventId: target.conversationId, status: "failed", reason: cause instanceof Error ? cause.message : "telegram_send_failed" }; }
  },
  checkpoint: async (eventId) => eventId,
  capabilities: () => ["poll"],
});

/** Official Meta WhatsApp Business Cloud API adapter. Consumer/Web transports are deliberately absent. */
export const createWhatsAppBusinessAdapter = (token: string, phoneNumberId: string): ChannelAdapterV1 => ({
  receive: async ({ verifiedWebhook }) => {
    if (verifiedWebhook === undefined) return [];
    const root = record(JSON.parse(Buffer.from(verifiedWebhook).toString("utf8")));
    const entries = Array.isArray(root?.entry) ? root.entry.map(record).filter((entry): entry is Record<string, unknown> => entry !== undefined) : [];
    return entries.flatMap((entry) => (Array.isArray(entry.changes) ? entry.changes : []).map(record).filter((change): change is Record<string, unknown> => change !== undefined).flatMap((change) => {
      const value = record(change.value); const messages = Array.isArray(value?.messages) ? value.messages.map(record).filter((message): message is Record<string, unknown> => message !== undefined) : [];
      const contacts = Array.isArray(value?.contacts) ? value.contacts.map(record).filter((contact): contact is Record<string, unknown> => contact !== undefined) : [];
      return messages.map((message) => ({ value, message, contact: contacts.find((contact) => text(contact.wa_id) === text(message.from)) }));
    }));
  },
  normalize: (event) => {
    const direct = record(event); const root = record(event); const entry = Array.isArray(root?.entry) ? record(root.entry[0]) : undefined; const change = entry && Array.isArray(entry.changes) ? record(entry.changes[0]) : undefined; const value = record(direct?.value) ?? record(change?.value); const message = record(direct?.message) ?? (value && Array.isArray(value.messages) ? record(value.messages[0]) : undefined);
    const contact = record(direct?.contact) ?? (value && Array.isArray(value.contacts) ? record(value.contacts[0]) : undefined); const id = text(message?.id); const from = text(message?.from); const body = text(record(message?.text)?.body); const account = text(record(value?.metadata)?.phone_number_id);
    if (id === undefined || from === undefined || body === undefined || account === undefined || account !== phoneNumberId) return undefined;
    return { provider: "whatsapp_business", accountId: account, conversationId: from, senderId: text(contact?.wa_id) ?? from, eventId: id, text: body, receivedAt: new Date().toISOString() };
  },
  send: async (target, message) => {
    try {
      const body = await json(`https://graph.facebook.com/v21.0/${phoneNumberId}/messages`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ messaging_product: "whatsapp", to: target.conversationId, type: "text", text: { body: message } }) });
      const response = record(body); const messages = Array.isArray(response?.messages) ? record(response.messages[0]) : undefined;
      return { provider: "whatsapp_business", eventId: target.conversationId, status: "sent", ...(text(messages?.id) === undefined ? {} : { providerReceiptId: text(messages?.id)! }) };
    } catch (cause) { return { provider: "whatsapp_business", eventId: target.conversationId, status: "failed", reason: cause instanceof Error ? cause.message : "whatsapp_business_send_failed" }; }
  },
  checkpoint: async (eventId) => eventId,
  capabilities: () => ["verified_webhook"],
});

/** Verifies Meta's signature over the exact request bytes before a webhook reaches normalization. */
export const verifyWhatsAppWebhook = (raw: Uint8Array, signature: string | undefined, appSecret: string): boolean => {
  const expected = `sha256=${createHmac("sha256", appSecret).update(raw).digest("hex")}`;
  if (signature === undefined || signature.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
};

/** Local macOS Messages database plus Apple Events send; permission failures stay recoverable. */
export const createIMessageAdapter = (): ChannelAdapterV1 => ({
  receive: async ({ cursor }) => {
    return readLocalMessagesAfter(cursor);
  },
  normalize: (event) => {
    const row = record(event); const id = row?.id; const sender = text(row?.sender); const body = text(row?.text);
    if (!Number.isSafeInteger(id) || sender === undefined || body === undefined) return undefined;
    return { provider: "imessage", accountId: "local_messages", conversationId: sender, senderId: sender, eventId: String(id), text: body, receivedAt: new Date().toISOString() };
  },
  send: async (target, message) => {
    try { await sendAppleScript("on run argv\n tell application \"Messages\" to send (item 1 of argv) to buddy (item 2 of argv) of service \"iMessage\"\nend run", [message, target.conversationId]); return { provider: "imessage", eventId: target.conversationId, status: "sent" }; }
    catch (cause) { return { provider: "imessage", eventId: target.conversationId, status: "failed", reason: cause instanceof Error ? cause.message : "messages_app_automation_denied" }; }
  },
  checkpoint: async (eventId) => eventId,
  capabilities: () => ["poll", "local_messages_database", "messages_app_send"],
});
