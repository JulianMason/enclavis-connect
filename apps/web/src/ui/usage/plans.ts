/** Common personal plans at the monthly price their official page stated when it was read on 4 Dec 2026.
 *  A plan whose price could not be confirmed carries no fee; the person types their own. */
export interface PlanChoice { readonly id: string; readonly name: string; readonly fee?: number; readonly source?: string }
export const PLANS: readonly PlanChoice[] = [
  { id: "claude-pro", name: "Claude Pro", fee: 20, source: "claude.com/pricing" },
  { id: "claude-max", name: "Claude Max", fee: 100, source: "claude.com/pricing" },
  { id: "claude-ultra", name: "Claude Ultra", fee: 200, source: "claude.com/pricing" },
  { id: "chatgpt-plus", name: "ChatGPT Plus", fee: 20, source: "help.openai.com/en/articles/6950777" },
  { id: "chatgpt-pro-100", name: "ChatGPT Pro 100", fee: 100, source: "help.openai.com/en/articles/9793128" },
  { id: "chatgpt-pro-200", name: "ChatGPT Pro 200", fee: 200, source: "help.openai.com/en/articles/9793128" },
  { id: "chatgpt-pro-500", name: "ChatGPT Pro 500", fee: 500, source: "help.openai.com/en/articles/9793128" },
  { id: "chatgpt-go", name: "ChatGPT Go" },
  { id: "opencode-go", name: "OpenCode Go", fee: 10, source: "opencode.ai/docs/console/go" },
  { id: "opencode-go-plus", name: "OpenCode Go Plus", fee: 40, source: "opencode.ai/docs/console/go" },
  { id: "other", name: "Other plan" },
];
export const PRICES_CHECKED = "4 Dec 2026";

/** The plan a person said each plan connection is on, kept in this browser beside the other screen choices. */
export interface PlanFee { readonly plan: string; readonly fee?: number }
const KEY = "enclavis.connect.plan-fees";
export const readPlanFees = (): Record<string, PlanFee> => {
  try { const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? "{}"); return kept !== null && typeof kept === "object" && !Array.isArray(kept) ? kept as Record<string, PlanFee> : {}; } catch { return {}; }
};
export const keepPlanFees = (fees: Record<string, PlanFee>): void => { try { localStorage.setItem(KEY, JSON.stringify(fees)); } catch { /* A browser that keeps nothing still shows the value for this visit. */ } };
