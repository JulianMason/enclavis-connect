import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { ChannelBindingCommandV1, ChannelDelivery } from "../../channels/index.js";
import type { CommandResponse } from "./connection-commands.js";

const json = (status: number, value: unknown): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const identifier = (value: unknown, maximum = 512): value is string => typeof value === "string" && /^[A-Za-z0-9._:@+\-]{1,512}$/.test(value) && value.length <= maximum;
const parsed = (raw: string): unknown => { try { return JSON.parse(raw); } catch { return undefined; } };
const clock = (value: unknown): value is string => typeof value === "string" && /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value);
const timeZone = (value: unknown): value is string => {
  if (typeof value !== "string" || value.length < 1 || value.length > 128) return false;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: value }).format(new Date(0)); return true; } catch { return false; }
};
export const parseChannelCommand = (value: unknown): ChannelBindingCommandV1 | undefined => {
  if (!record(value)) return undefined;
  if (value.kind === "revoke" && identifier(value.deliveryId, 128)) return { kind: "revoke", deliveryId: value.deliveryId };
  const quiet = record(value.quietHours) && clock(value.quietHours.start) && clock(value.quietHours.end) && timeZone(value.quietHours.timeZone) ? { start: value.quietHours.start, end: value.quietHours.end, timeZone: value.quietHours.timeZone } : undefined;
  const fanout = value.allFanoutLimit === undefined ? 5 : Number(value.allFanoutLimit);
  if (value.kind === "bind" && (value.provider === "imessage" || value.provider === "telegram" || value.provider === "whatsapp_business") && identifier(value.connectionId, 128) && Number.isSafeInteger(value.connectionGeneration) && Number(value.connectionGeneration) > 0 && identifier(value.accountId) && identifier(value.conversationId) && identifier(value.senderId) && identifier(value.agentId, 64) && Number.isSafeInteger(fanout) && fanout >= 1 && fanout <= 10 && (value.quietHours === undefined || quiet !== undefined)) return { kind: "bind", provider: value.provider, connectionId: value.connectionId, connectionGeneration: Number(value.connectionGeneration), accountId: value.accountId, conversationId: value.conversationId, senderId: value.senderId, agentId: value.agentId, allFanoutLimit: fanout, ...(quiet === undefined ? {} : { quietHours: quiet }) };
  return undefined;
};
export const handleChannelPrepare = async (channels: ChannelDelivery, raw: string, session: string | undefined): Promise<CommandResponse> => { const command = parseChannelCommand(parsed(raw)); return command === undefined ? json(400, { error: "invalid_channel_command" }) : json(200, await channels.prepare(command, session)); };
export const handleChannelApply = async (channels: ChannelDelivery, raw: string, confirmationContext: string): Promise<CommandResponse> => {
  const value = parsed(raw); if (!record(value) || !identifier(value.planId) || typeof value.planDigest !== "string" || (value.decision !== "approve" && value.decision !== "deny")) return json(400, { error: "invalid_owner_confirmation" });
  return json(200, await channels.apply(value.planId, createOwnerConfirmation({ planId: value.planId, planDigest: value.planDigest, decision: value.decision, confirmationContext, confirmedAt: new Date().toISOString() })));
};
