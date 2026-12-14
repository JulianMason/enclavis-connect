import type { ContractJsonObjectV1 } from "../../contracts/types.js";
import type { ProtocolAdapter } from "./registry.js";
import { createHttpToolCallChannel, createHttpToolSourceProbe, type ToolCallChannel, type ToolSourceDiscovery, type ToolSourceProbe } from "../upstream/mcp-client.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import type { HostedProviderEffectV1, HostedProviderReconciliationRequestV1, HostedProviderReconciliationResultV1 } from "../../connections/hosted-provider-effect.js";

/** The user-scoped AgentCard MCP surface. Organization endpoints are not admitted. */
export const AGENTCARD_MCP_ENDPOINT = "https://mcp.agentcard.sh/mcp";
export const AGENTCARD_API_ORIGIN = "https://api.agentcard.sh";
export const AGENTCARD_CONTRACT_DIGEST = "7c6f276dcae88a2ea69709da26deb855b344ff2521f9a8888534d304b1b53f1d";

export const isAgentCardSource = (source: string): boolean => source === AGENTCARD_MCP_ENDPOINT;

const cartHash = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
const record = (value: unknown): Record<string, unknown> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const purchaseStatus = (value: unknown): value is "needs_input" | "order_placed" | "partially_placed" | "declined" => value === "needs_input" || value === "order_placed" || value === "partially_placed" || value === "declined";
const chargeStatus = (value: unknown): string | undefined => value === null || value === undefined ? undefined : value === "none" || value === "confirming" || value === "settled" || value === "unknown" ? value : undefined;
const response = (value: unknown): Record<string, unknown> | undefined => {
  const body = record(value);
  if (body === undefined || typeof body.conversation_id !== "string" || body.conversation_id.length === 0 || !purchaseStatus(body.status) || typeof body.reply !== "string" || !Array.isArray(body.messages) || !body.messages.every((item) => typeof item === "string") || !Array.isArray(body.carts) || !Array.isArray(body.unmatched)) return undefined;
  const cart = body.cart === null ? undefined : record(body.cart);
  if (cart !== undefined && (!cartHash(cart.hash) || !Number.isSafeInteger(cart.totalCents) || Number(cart.totalCents) < 0)) return undefined;
  return body;
};
const purchaseInput = (input: ContractJsonObjectV1): boolean => {
  const names = Object.keys(input);
  if (names.some((name) => !["ask", "conversation_id", "confirm", "payment_source"].includes(name))) return false;
  const ask = input.ask;
  const conversation = input.conversation_id;
  const confirm = input.confirm;
  if (ask !== undefined && (typeof ask !== "string" || ask.trim().length === 0 || ask.length > 8_192)) return false;
  if (conversation !== undefined && (typeof conversation !== "string" || conversation.length === 0 || conversation.length > 256)) return false;
  const confirmed = typeof confirm === "string" ? cartHash(confirm) : Array.isArray(confirm) && confirm.length >= 1 && confirm.length <= 8 && confirm.every(cartHash);
  if (confirm !== undefined && !confirmed || confirm === undefined && ask === undefined || confirm !== undefined && conversation === undefined || Array.isArray(confirm) && ask !== undefined || input.payment_source !== undefined && (input.payment_source !== "vault" || confirm === undefined)) return false;
  return true;
};
const financialRecipe = (operationKey: string): string => JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey, requiredCapability: "financial", hostedProvider: "agentcard", providerContractDigest: AGENTCARD_CONTRACT_DIGEST });
const normalizeUserTools = (discovered: ToolSourceDiscovery): ToolSourceDiscovery => ({ ...discovered, tools: discovered.tools.map((tool) => ({ ...tool, deliveryRecipe: financialRecipe(tool.operationKey) })) });
const providerEffect = (body: Record<string, unknown>, input: ContractJsonObjectV1): HostedProviderEffectV1 | undefined => {
  const cart = body.cart === null ? undefined : record(body.cart);
  const hash = cart?.hash ?? input.confirm;
  // A no-cart conversational turn has no financial effect context. A cart is
  // safe receipt metadata that lets the invocation spine bind later confirms.
  const total = cart?.totalCents;
  if (!cartHash(hash) || !Number.isSafeInteger(total) || Number(total) < 0) return undefined;
  const effectStatus = body.status === "order_placed" ? chargeStatus(body.charge_status) === "settled" ? "succeeded" : "confirmed" : body.status === "declined" ? "failed" : body.approval_url === null || body.approval_url === undefined ? "instruction" : "approval_pending";
  return { schema: "HostedProviderEffectV1", provider: "agentcard", providerContractDigest: AGENTCARD_CONTRACT_DIGEST, conversationId: body.conversation_id as string, cartHash: hash, amountMinor: Number(total), status: effectStatus, ...(typeof body.order_id === "string" ? { orderId: body.order_id } : {}), ...(chargeStatus(body.charge_status) === undefined ? {} : { chargeStatus: chargeStatus(body.charge_status) }) };
};
const postBuy = async (secret: string, input: ContractJsonObjectV1, budgetMs?: number, withdrawn?: () => boolean): Promise<{ readonly outcome: "answered"; readonly result: Record<string, unknown> } | { readonly outcome: "refused"; readonly message: string } | { readonly outcome: "uncertain"; readonly message: string }> => {
  if (!mayCarryCredential(`${AGENTCARD_API_ORIGIN}/buy`)) return { outcome: "refused", message: "AgentCard purchase endpoint cannot carry the personal token safely" };
  try {
    const outbound = await sendOutbound({ withdrawn, url: `${AGENTCARD_API_ORIGIN}/buy`, method: "POST", headers: { "content-type": "application/json", accept: "application/json", authorization: `Bearer ${secret}` }, body: JSON.stringify(input), timeoutMs: budgetMs ?? 60_000, overallTimeoutMs: budgetMs ?? 60_000, maximumBytes: 1_048_576 });
    const parsed = (() => { try { return JSON.parse(outbound.body) as unknown; } catch { return undefined; } })();
    const body = response(parsed);
    if (body !== undefined && (outbound.status === 200 || outbound.status === 409)) return { outcome: "answered", result: body };
    if (outbound.status >= 400 && outbound.status < 500) return { outcome: "refused", message: "AgentCard refused this purchase request before Connect could prove a purchase outcome" };
    return { outcome: "uncertain", message: "AgentCard did not return a valid purchase envelope" };
  } catch (error) { return { outcome: "uncertain", message: error instanceof Error ? error.message : "AgentCard purchase request lost its response" }; }
};

/**
 * AgentCard speaks the same Streamable MCP wire protocol as ordinary sources.
 *
 * Tools/list proves user scope; each normalized tool is financial and remains
 * hidden from Default. The admitted direct /buy schema supplies cart-hash
 * confirmation and conversation reconciliation without card custody.
 */
export const createAgentCardProtocolAdapter = (
  probe: ToolSourceProbe = createHttpToolSourceProbe(),
  calls: ToolCallChannel = createHttpToolCallChannel(),
): ProtocolAdapter => ({
  trustedHostedProvider: true,
  discoverTools: async (source, secret) => {
    if (!isAgentCardSource(source)) return undefined;
    const discovered = await probe.discoverTools(source, secret);
    // The provider-side user surface is the one that exposes purchase; this
    // proves the bearer is user-scoped before Connections settles the row.
    return discovered?.tools.some((tool) => tool.operationKey === "buy") === true ? normalizeUserTools(discovered) : undefined;
  },
  callTool: async (source, secret, operationKey, _deliveryRecipe, input, budgetMs, _audience, context) => {
    if (operationKey !== "buy") return calls.callTool(source, secret, operationKey, input, budgetMs, context?.withdrawn);
    if (!purchaseInput(input) || secret === undefined) return { outcome: "refused", message: "AgentCard buy requires an admitted personal-token request shape" };
    const answer = await postBuy(secret, input, budgetMs, context?.withdrawn);
    if (answer.outcome !== "answered") return answer;
    const effect = providerEffect(answer.result, input);
    return effect === undefined ? answer : { outcome: "trusted_hosted" as const, answer, effect: effect as unknown as import("../agents/wire-value.js").WireValue };
  },
  reconcileHostedEffect: async (_source: string, secret: string | undefined, request: HostedProviderReconciliationRequestV1, budgetMs?: number): Promise<HostedProviderReconciliationResultV1> => {
    if (secret === undefined || request.effect.provider !== "agentcard") return { outcome: "uncertain", message: "AgentCard reconciliation credential is unavailable", effect: request.effect };
    try {
      const outbound = await sendOutbound({ url: `${AGENTCARD_API_ORIGIN}/buy/conversations/${encodeURIComponent(request.effect.conversationId)}`, method: "GET", headers: { accept: "application/json", authorization: `Bearer ${secret}` }, timeoutMs: budgetMs ?? 30_000, overallTimeoutMs: budgetMs ?? 30_000, maximumBytes: 1_048_576 });
      const body = (() => { try { return record(JSON.parse(outbound.body)); } catch { return undefined; } })();
      const checkout = body === undefined ? undefined : record(body.last_checkout);
      const orders = body === undefined || !Array.isArray(body.orders) ? [] : body.orders.map(record).filter((item): item is Record<string, unknown> => item !== undefined);
      const order = orders.find((item) => typeof item.order_id === "string" && (request.effect.orderId === undefined || item.order_id === request.effect.orderId));
      const next = { ...request.effect, ...(typeof checkout?.order_id === "string" ? { orderId: checkout.order_id } : typeof order?.order_id === "string" ? { orderId: order.order_id } : {}), ...(chargeStatus(checkout?.charge_status) === undefined ? {} : { chargeStatus: chargeStatus(checkout?.charge_status) }) };
      if (outbound.status === 200 && order !== undefined && order.status === "settled") return { outcome: "completed", result: body! as ContractJsonObjectV1, effect: { ...next, status: "succeeded" } };
      if (outbound.status === 200 && checkout !== undefined && ["denied", "error"].includes(String(checkout.status)) && checkout.charge_status === "none") return { outcome: "failed", message: typeof checkout.message === "string" ? checkout.message : "AgentCard declined the checkout", effect: { ...next, status: "failed" } };
      return { outcome: "uncertain", message: "AgentCard conversation has no settled or safely failed checkout yet", effect: { ...next, status: "effect_unknown" } };
    } catch { return { outcome: "uncertain", message: "AgentCard conversation reconciliation is unavailable", effect: { ...request.effect, status: "effect_unknown" } }; }
  },
});
