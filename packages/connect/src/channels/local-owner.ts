import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../agent-access/index.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { ChannelDeliverySnapshotV1, OwnerConfirmationV1 } from "../contracts/types.js";
import { findLiveAttachment } from "../internal/persistence/attachment-store.js";
import { listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { createPlanSupersede } from "../internal/plan-supersede.js";
import { createPlanTombstones } from "../internal/plan-tombstones.js";
import { checkpointChannelDelivery, findChannelDelivery, insertChannelDelivery, listChannelDeliveries, revokeChannelDelivery, type ChannelDeliveryBindingRow } from "../internal/persistence/channel-delivery-store.js";
import type { ChannelAdapterV1, ChannelBindingCommandV1, ChannelDelivery, ChannelDeliveryReceiptV1, ChannelMessageV1, ChannelPlanV1, ChannelProviderV1, ChannelResultV1 } from "./index.js";
import { createIMessageAdapter, createTelegramAdapter, createWhatsAppBusinessAdapter, verifyWhatsAppWebhook } from "./transports.js";

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const id = (value: unknown, maximum = 512): value is string => typeof value === "string" && /^[A-Za-z0-9._:@+\-]{1,512}$/.test(value) && value.length <= maximum;
const eventText = (value: string): string | undefined => value.length > 0 && value.length <= 12_000 ? value : undefined;
const validQuietHours = (value: ChannelBindingCommandV1["quietHours"]): boolean => {
  if (value === undefined || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.start) || !/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value.end) || value.timeZone.length < 1 || value.timeZone.length > 128) return value === undefined;
  try { new Intl.DateTimeFormat("en-GB", { timeZone: value.timeZone }).format(new Date(0)); return true; } catch { return false; }
};
type Pending = Readonly<{ readonly command: ChannelBindingCommandV1; readonly planDigest: string; readonly expiresAtMs: number }>;
const planLifetimeMs = 5 * 60_000;
export interface LocalChannelDeliveryOptions { readonly database: DatabaseSync; readonly agents: AgentAccess; readonly credentialFor: (reference: { readonly connectionId: string; readonly generation: number }) => Promise<string | undefined>; readonly clock?: () => Date }

/** The private owner persists a binding, cursor, event identities and receipt only. */
export const createLocalChannelDelivery = ({ database, agents, credentialFor, clock = () => new Date() }: LocalChannelDeliveryOptions): ChannelDelivery => {
  const pending = new Map<string, Pending>();
  // A plan leaves memory once it is withdrawn, expires or is answered. Only its answer stays a while, so the same confirmation is told the same thing again.
  const closedPlans = createPlanTombstones<{ readonly planDigest: string; readonly result: ChannelResultV1 }>();
  const closePlan = (planId: string): void => { const plan = pending.get(planId); if (plan !== undefined && pending.delete(planId)) closedPlans.set(planId, { planDigest: plan.planDigest, result: { schema: "ChannelResultV1", status: "rejected", reason: "plan_expired" } }); };
  const dropExpired = (): void => { for (const [planId, plan] of pending) if (plan.expiresAtMs <= clock().getTime()) closePlan(planId); };
  setInterval(dropExpired, 30_000).unref();
  const supersede = createPlanSupersede((planId) => pending.has(planId), closePlan);
  const polling = new Map<string, ReturnType<typeof setInterval>>();
  const pollingNow = new Set<string>();
  const rateWindows = new Map<string, number[]>();
  const now = (): string => clock().toISOString();
  const adapterFor = async (binding: ChannelDeliveryBindingRow): Promise<ChannelAdapterV1 | undefined> => {
    if (binding.provider === "imessage") return createIMessageAdapter();
    const secret = await credentialFor({ connectionId: binding.connectionId, generation: binding.connectionGeneration });
    if (secret === undefined || secret.length === 0) return undefined;
    if (binding.provider === "telegram") return createTelegramAdapter(secret);
    try {
      const credentials = JSON.parse(secret) as { accessToken?: unknown; appSecret?: unknown };
      return typeof credentials.accessToken === "string" && credentials.accessToken.length > 0 && typeof credentials.appSecret === "string" && credentials.appSecret.length > 0 ? createWhatsAppBusinessAdapter(credentials.accessToken, binding.accountId) : undefined;
    } catch { return undefined; }
  };
  const snapshot = async (): Promise<ChannelDeliverySnapshotV1> => {
    const deliveries = listChannelDeliveries(database);
    if (deliveries.length === 0) return { schema: "ChannelDeliverySnapshotV1", status: "empty", deliveries: [] };
    return { schema: "ChannelDeliverySnapshotV1", status: deliveries.some((delivery) => delivery.status === "degraded") ? "degraded" : "ready", deliveries };
  };
  const reject = (reason: string): ChannelPlanV1 => ({ schema: "ChannelPlanV1", status: "rejected", reason });
  const receipt = (provider: ChannelProviderV1, eventId: string, status: ChannelDeliveryReceiptV1["status"], reason?: string): ChannelDeliveryReceiptV1 => ({ provider, eventId, status, ...(reason === undefined ? {} : { reason }) });
  const sameRoute = (left: ChannelDeliveryBindingRow, right: ChannelDeliveryBindingRow): boolean => left.provider === right.provider && left.connectionId === right.connectionId && left.connectionGeneration === right.connectionGeneration && left.accountId === right.accountId && left.conversationId === right.conversationId && left.senderId === right.senderId;
  const routeBindings = (binding: ChannelDeliveryBindingRow): readonly ChannelDeliveryBindingRow[] => listChannelDeliveries(database).map((item) => findChannelDelivery(database, item.deliveryId)).filter((item): item is ChannelDeliveryBindingRow => item !== undefined && sameRoute(binding, item)).sort((left, right) => left.deliveryId.localeCompare(right.deliveryId));
  const minuteAt = (date: Date, timeZone: string): number | undefined => {
    try {
      const parts = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).formatToParts(date);
      const hour = Number(parts.find((part) => part.type === "hour")?.value); const minute = Number(parts.find((part) => part.type === "minute")?.value);
      return Number.isInteger(hour) && Number.isInteger(minute) ? hour * 60 + minute : undefined;
    } catch { return undefined; }
  };
  const clockMinute = (value: string): number => Number(value.slice(0, 2)) * 60 + Number(value.slice(3, 5));
  const isQuiet = (binding: ChannelDeliveryBindingRow): boolean => {
    if (binding.quietHours.status === "disabled") return false;
    const minute = minuteAt(clock(), binding.quietHours.timeZone); if (minute === undefined) return true;
    const start = clockMinute(binding.quietHours.start); const end = clockMinute(binding.quietHours.end);
    return start === end || (start < end ? minute >= start && minute < end : minute >= start || minute < end);
  };
  const dispatchOne = async (binding: ChannelDeliveryBindingRow, adapter: ChannelAdapterV1, message: ChannelMessageV1, prompt: string, cursor: string | undefined): Promise<ChannelDeliveryReceiptV1> => {
    if (binding.recentEventIds.includes(message.eventId)) return receipt(binding.provider, message.eventId, "sent", "duplicate_already_checkpointed");
    if (isQuiet(binding)) {
      const quiet = receipt(binding.provider, message.eventId, "failed", "quiet_hours_active");
      checkpointChannelDelivery(database, binding.deliveryId, message.eventId, cursor, JSON.stringify(quiet), "ready", "idle", now());
      return quiet;
    }
    checkpointChannelDelivery(database, binding.deliveryId, message.eventId, cursor, JSON.stringify(receipt(binding.provider, message.eventId, "unknown", "inbound_invocation_started")), "degraded", "inbound_invocation_uncertain", now());
    const wake = agents.channelWake === undefined ? { status: "unsupported" as const, reason: "agent_channel_wake_unavailable" } : await agents.channelWake({ agentId: binding.agentId, attachmentGeneration: binding.attachmentGeneration, toolkitId: binding.toolkitId, message: prompt, idempotencyKey: createHash("sha256").update(`${binding.deliveryId}\u0000${message.eventId}`).digest("hex") });
    if (wake.status !== "completed") {
      const failed = receipt(binding.provider, message.eventId, "failed", wake.reason);
      checkpointChannelDelivery(database, binding.deliveryId, message.eventId, cursor, JSON.stringify(failed), "degraded", "inbound_invocation_failed", now());
      return failed;
    }
    const outbound = { accountId: message.accountId, conversationId: message.conversationId, eventId: message.eventId, message: `[${binding.agentId}] ${wake.text}` };
    checkpointChannelDelivery(database, binding.deliveryId, message.eventId, cursor, JSON.stringify(receipt(binding.provider, message.eventId, "unknown", "outbound_delivery_pending")), "degraded", "outbound_delivery_uncertain", now(), JSON.stringify(outbound));
    const providerReceipt = await adapter.send(message, outbound.message);
    checkpointChannelDelivery(database, binding.deliveryId, message.eventId, cursor, JSON.stringify(providerReceipt), providerReceipt.status === "sent" ? "ready" : "degraded", providerReceipt.status === "sent" ? "idle" : "outbound_delivery_failed", now(), providerReceipt.status === "sent" ? undefined : JSON.stringify(outbound));
    return providerReceipt;
  };
  const dispatch = async (binding: ChannelDeliveryBindingRow, adapter: ChannelAdapterV1, message: ChannelMessageV1): Promise<ChannelDeliveryReceiptV1 | undefined> => {
    if (message.provider !== binding.provider || message.accountId !== binding.accountId || message.conversationId !== binding.conversationId || message.senderId !== binding.senderId || !id(message.eventId) || eventText(message.text) === undefined) return undefined;
    const routeKey = [binding.provider, binding.connectionId, binding.connectionGeneration, binding.accountId, binding.conversationId, binding.senderId].join("\u0000");
    const at = clock().getTime();
    for (const [key, seen] of rateWindows) if ((seen.at(-1) ?? 0) <= at - 60_000) rateWindows.delete(key);
    const window = (rateWindows.get(routeKey) ?? []).filter((seen) => seen > at - 60_000);
    if (window.length >= 20) { rateWindows.set(routeKey, window); return receipt(binding.provider, message.eventId, "failed", "rate_limited_retry_after_window"); }
    rateWindows.set(routeKey, [...window, at]);
    const mention = /^@([A-Za-z0-9_-]{1,64})\s+([\s\S]+)$/.exec(message.text);
    const available = routeBindings(binding);
    if (mention?.[1] === "all" && available.length > binding.allFanoutLimit) {
      const limited = receipt(binding.provider, message.eventId, "failed", "all_fanout_limit_exceeded");
      checkpointChannelDelivery(database, binding.deliveryId, message.eventId, await adapter.checkpoint(message.eventId), JSON.stringify(limited), "degraded", "inbound_invocation_failed", now());
      return limited;
    }
    const targets = mention?.[1] === "all" ? available.slice(0, binding.allFanoutLimit) : mention === null ? [binding] : available.filter((candidate) => candidate.agentId === mention[1]);
    if (targets.length === 0) {
      const reason = "unknown_agent_route";
      checkpointChannelDelivery(database, binding.deliveryId, message.eventId, await adapter.checkpoint(message.eventId), JSON.stringify(receipt(binding.provider, message.eventId, "failed", reason)), "degraded", "inbound_invocation_failed", now());
      return receipt(binding.provider, message.eventId, "failed", reason);
    }
    const cursor = await adapter.checkpoint(message.eventId);
    let latest: ChannelDeliveryReceiptV1 | undefined;
    for (const target of targets) latest = await dispatchOne(target, adapter, message, mention?.[2] ?? message.text, cursor);
    return latest;
  };
  const poll = async (deliveryId: string): Promise<void> => {
    if (pollingNow.has(deliveryId)) return;
    pollingNow.add(deliveryId);
    const binding = findChannelDelivery(database, deliveryId); if (binding === undefined || binding.provider === "whatsapp_business") { pollingNow.delete(deliveryId); return; }
    try {
      const adapter = await adapterFor(binding); if (adapter === undefined) { checkpointChannelDelivery(database, binding.deliveryId, "channel_unavailable", binding.ingressCursor, JSON.stringify(receipt(binding.provider, "channel_unavailable", "failed", "connection_credential_unavailable")), "degraded", "provider_unavailable", now()); return; }
      for (const event of await adapter.receive({ cursor: binding.ingressCursor })) { const message = adapter.normalize(event); if (message !== undefined) await dispatch(binding, adapter, message); }
    } catch (cause) { checkpointChannelDelivery(database, binding.deliveryId, "channel_unavailable", binding.ingressCursor, JSON.stringify(receipt(binding.provider, "channel_unavailable", "failed", cause instanceof Error ? cause.message : "channel_poll_failed")), "degraded", "provider_unavailable", now()); }
    finally { pollingNow.delete(deliveryId); }
  };
  const startPolling = (deliveryId: string): void => { const binding = findChannelDelivery(database, deliveryId); if (binding === undefined || binding.provider === "whatsapp_business") return; const primary = routeBindings(binding)[0]; if (primary?.deliveryId !== deliveryId || polling.has(deliveryId)) return; void poll(deliveryId); const timer = setInterval(() => { void poll(deliveryId); }, 15_000); timer.unref(); polling.set(deliveryId, timer); };
  const stopPolling = (deliveryId: string): void => { const timer = polling.get(deliveryId); if (timer !== undefined) clearInterval(timer); polling.delete(deliveryId); };
  const reconcileRoutePolling = (binding: ChannelDeliveryBindingRow): void => { const group = routeBindings(binding); for (const item of group) stopPolling(item.deliveryId); if (group[0] !== undefined) startPolling(group[0].deliveryId); };
  /** Carries out a confirmed plan. Every answer it gives is the plan's last. */
  const settle = (plan: Pending, decision: OwnerConfirmationV1["decision"]): ChannelResultV1 => {
    if (decision !== "approve") return { schema: "ChannelResultV1", status: "rejected", reason: "owner_denied" };
    if (plan.command.kind === "revoke") { const prior = findChannelDelivery(database, plan.command.deliveryId!); stopPolling(plan.command.deliveryId!); const revoked = revokeChannelDelivery(database, plan.command.deliveryId!, now()); if (revoked && prior !== undefined) { const remaining = routeBindings(prior); if (remaining[0] !== undefined) startPolling(remaining[0].deliveryId); } return revoked ? { schema: "ChannelResultV1", status: "revoked", deliveryId: plan.command.deliveryId! } : { schema: "ChannelResultV1", status: "rejected", reason: "channel_delivery_not_found" }; }
    const command = plan.command; const attachment = findLiveAttachment(database, command.agentId!); if (attachment?.lifecycleState !== "attached") return { schema: "ChannelResultV1", status: "rejected", reason: "agent_not_attached" };
    const deliveryId = randomUUID();
    try { insertChannelDelivery(database, { deliveryId, provider: command.provider!, connectionId: command.connectionId!, connectionGeneration: command.connectionGeneration!, accountId: command.accountId!, conversationId: command.conversationId!, senderId: command.senderId!, agentId: command.agentId!, attachmentGeneration: attachment.generation, toolkitId: attachment.toolkitId, allFanoutLimit: command.allFanoutLimit ?? 5, quietHours: command.quietHours === undefined ? { status: "disabled" } : { status: "enabled", ...command.quietHours } }, now(), command.provider === "whatsapp_business" ? { status: "degraded", recoveryState: "provider_unavailable" } : undefined); }
    catch { return { schema: "ChannelResultV1", status: "rejected", reason: "channel_binding_conflict" }; }
    const created = findChannelDelivery(database, deliveryId); if (created !== undefined) reconcileRoutePolling(created); return { schema: "ChannelResultV1", status: "applied", deliveryId };
  };
  return {
    snapshot,
    prepare: async (command, session) => {
      const holdNewest = supersede.claim();
      if (command.kind === "revoke") { if (!id(command.deliveryId, 128) || findChannelDelivery(database, command.deliveryId) === undefined) return reject("channel_delivery_not_found"); }
      else {
        if (command.provider === undefined || !id(command.connectionId, 128) || !Number.isSafeInteger(command.connectionGeneration) || command.connectionGeneration! < 1 || !id(command.accountId) || !id(command.conversationId) || !id(command.senderId) || !id(command.agentId, 64) || !Number.isSafeInteger(command.allFanoutLimit ?? 5) || (command.allFanoutLimit ?? 5) < 1 || (command.allFanoutLimit ?? 5) > 10 || !validQuietHours(command.quietHours)) return reject("invalid_channel_binding");
        const connection = listToolConnections(database).find((row) => row.connectionId === command.connectionId && row.generation === command.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
        if (connection === undefined || (command.provider !== "imessage" && (connection.credentialKind !== "api_key" || connection.credentialLocator === undefined))) return reject("channel_connection_not_ready");
        const attachment = findLiveAttachment(database, command.agentId); if (attachment?.lifecycleState !== "attached" || attachment.modelCanary !== "pass") return reject("agent_not_attached");
      }
      dropExpired(); const planId = randomUUID(); const planDigest = digest(command); pending.set(planId, { command, planDigest, expiresAtMs: clock().getTime() + planLifetimeMs }); holdNewest(session, command.kind === "revoke" ? [command.kind, command.deliveryId] : [command.kind, command.connectionId, command.conversationId, command.agentId], planId);
      return { schema: "ChannelPlanV1", status: "ready", planId, planDigest, changes: command.kind === "bind" ? [`Bind ${command.provider} conversation to ${command.agentId}.`, `Allow @all to reach at most ${command.allFanoutLimit ?? 5} paired harnesses.`, command.quietHours === undefined ? "Deliver at any hour." : `Pause delivery from ${command.quietHours.start} to ${command.quietHours.end} in ${command.quietHours.timeZone}.`] : [`Revoke Channel delivery ${command.deliveryId}.`] };
    },
    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<ChannelResultV1> => {
      dropExpired(); const plan = pending.get(planId); const ended = plan === undefined ? closedPlans.get(planId) : undefined;
      if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId || confirmation.planDigest !== (plan ?? ended)?.planDigest) return { schema: "ChannelResultV1", status: "rejected", reason: "channel_plan_not_confirmed" };
      if (plan === undefined) return ended!.result;
      // A valid answer closes the plan either way and is kept, so a denied plan cannot be approved later and the same confirmation is told the same thing again.
      pending.delete(planId);
      const result = settle(plan, confirmation.decision);
      closedPlans.set(planId, { planDigest: plan.planDigest, result });
      return result;
    },
    receive: async (deliveryId, event, verifiedWebhook, webhookSignature) => {
      const binding = findChannelDelivery(database, deliveryId); if (binding === undefined) return undefined;
      const adapter = await adapterFor(binding); if (adapter === undefined) return receipt(binding.provider, "channel_unavailable", "failed", "connection_credential_unavailable");
      if (binding.provider === "whatsapp_business") {
        if (verifiedWebhook === undefined) return receipt(binding.provider, "webhook", "failed", "webhook_not_verified");
        const encoded = await credentialFor({ connectionId: binding.connectionId, generation: binding.connectionGeneration });
        let appSecret: string | undefined;
        try { const parsed = JSON.parse(encoded ?? "") as { appSecret?: unknown }; appSecret = typeof parsed.appSecret === "string" ? parsed.appSecret : undefined; } catch { /* unavailable is an honest ingress state */ }
        if (appSecret === undefined) return receipt(binding.provider, "webhook", "failed", "webhook_authority_unavailable");
        if (!verifyWhatsAppWebhook(verifiedWebhook, webhookSignature, appSecret)) return receipt(binding.provider, "webhook", "failed", "webhook_signature_invalid");
      }
      let inbound: readonly unknown[];
      try { inbound = binding.provider === "whatsapp_business" ? await adapter.receive({ verifiedWebhook }) : [event]; }
      catch { return receipt(binding.provider, "invalid", "failed", "invalid_channel_event"); }
      let latest: ChannelDeliveryReceiptV1 | undefined;
      for (const item of inbound) { const message = adapter.normalize(item); if (message !== undefined) latest = await dispatch(binding, adapter, message); }
      return latest ?? receipt(binding.provider, "invalid", "failed", "invalid_channel_event");
    },
    recover: async () => {
      for (const delivery of listChannelDeliveries(database)) {
        const binding = findChannelDelivery(database, delivery.deliveryId);
        // A known failed provider response can be retried from the temporary
        // delivery payload. An uncertain response is never replayed: provider
        // idempotency is not common to Messages, Telegram, and WhatsApp, so a
        // blind retry could duplicate a real-world message.
        if (binding?.recoveryState === "outbound_delivery_failed" && binding.pendingOutbound !== undefined && !pollingNow.has(binding.deliveryId)) {
          pollingNow.add(binding.deliveryId);
          try {
            const adapter = await adapterFor(binding);
            if (adapter === undefined) continue;
            const sent = await adapter.send(binding.pendingOutbound, binding.pendingOutbound.message);
            checkpointChannelDelivery(database, binding.deliveryId, binding.pendingOutbound.eventId, binding.ingressCursor, JSON.stringify(sent), sent.status === "sent" ? "ready" : "degraded", sent.status === "sent" ? "idle" : "outbound_delivery_failed", now(), sent.status === "sent" ? undefined : JSON.stringify(binding.pendingOutbound));
          } finally { pollingNow.delete(binding.deliveryId); }
        }
        startPolling(delivery.deliveryId);
      }
    },
    close: async () => { for (const deliveryId of [...polling.keys()]) stopPolling(deliveryId); },
  };
};
