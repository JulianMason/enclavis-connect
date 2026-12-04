import { clock, count, dayName, money, secs, tokens } from "../../data/say";
import type { UsageAmountV1, UsageCallV1, UsageDimensionV1, UsageGroupV1 } from "../../../../../packages/connect/src/contracts/usage-types";
import { partsOf, partsWords } from "./parts";

/* How the Usage screen says its figures, in one place so every part of it says them alike. */
/** A count, said whole: a provider that reports part of a token still reads as whole tokens. */
export const number = (value: number | undefined): string => value === undefined ? "Not reported" : Math.round(value).toLocaleString("en-GB");
/** A share or a ratio, to one place. */
export const ratio = (value: number): string => value.toLocaleString("en-GB", { maximumFractionDigits: 1 });
/** API value set against a plan fee: times the fee once it reaches it, else the share of it, so a small value never reads as 0×. */
export const againstFee = (value: number, fee: number): readonly [string, string] => {
  if (value >= fee) return [`${ratio(value / fee)}×`, "the"];
  const share = value / fee * 100;
  return [share > 0 && share < 0.05 ? "under 0.1%" : `${ratio(share)}%`, "of the"];
};
const SOURCE: Record<UsageAmountV1["provenance"], string> = { provider_reported: "Reported by the provider", derived_sum: "Sum of figures the provider reported", measured: "Measured by Connect", estimate: "Estimated by Connect", unavailable: "Not reported" };
export const STATE: Record<UsageCallV1["lifecycle"], { word: string; tone: string }> = { in_flight: { word: "Running", tone: " idle" }, succeeded: { word: "Done", tone: "" }, failed: { word: "Failed", tone: " warn" }, effect_unknown: { word: "Result unknown", tone: " warn" } };
/** Each way to read the calls, in the order the tabs show them. */
export const DIMENSIONS: readonly (readonly [UsageDimensionV1, string])[] = [["model", "Model"], ["harness", "Harness"], ["connection", "Connection"], ["provider", "Provider"], ["skill", "Skill"], ["tool", "Tool"]];
/** What a picked group splits into next: a provider into its models, a connection into its tools. */
export const SPLITS: Record<UsageDimensionV1, UsageDimensionV1> = { provider: "model", model: "harness", harness: "model", connection: "tool", skill: "tool", tool: "harness", billing: "model" };
/** What a group with no key holds: calls that carry no key for the dimension. */
export const UNKEYED: Record<UsageDimensionV1, string> = { harness: "Unknown harness", model: "Unknown model", provider: "Unknown provider", connection: "No connection", skill: "Not from a skill", tool: "Unknown tool", billing: "Unknown billing" };
/** What the remainder row folds, in the plural. */
export const FOLDED: Record<UsageDimensionV1, string> = { harness: "harnesses", model: "models", provider: "providers", connection: "connections", skill: "skills", tool: "tools", billing: "billings" };
/** The section icon a row wears when its thing has no mark of its own. */
export const ICON: Record<UsageDimensionV1, string> = { harness: "agents", model: "models", provider: "models", connection: "connections", skill: "skills", tool: "connections", billing: "models" };
/** The label every estimated figure wears. */
export const ESTIMATED = "Estimated at public API prices";
/** How many calls carried a figure, said when only some of them did. */
export const reportedBy = (amount: UsageAmountV1, calls: number): string => amount.value === undefined ? "No provider sent it" : amount.provenance === "derived_sum" && amount.reportedCalls !== undefined ? amount.reportedCalls < calls ? `Reported for ${amount.reportedCalls} of ${count(calls, "call")}` : "Sum of provider figures" : amount.reportedCalls !== undefined && amount.reportedCalls < calls ? `${SOURCE[amount.provenance]} for ${amount.reportedCalls} of ${count(calls, "call")}` : SOURCE[amount.provenance];
export const cost = (amount: UsageAmountV1): string => amount.value === undefined ? "Not reported" : money(amount.value);
export const priced = (amount: UsageAmountV1, calls: number): string => amount.value === undefined ? "No provider sent a price" : reportedBy(amount, calls);
/** Input and output said apart, never summed into one blended count. Input is all input, cached or not. */
export const inOut = (input: number, output: number): string => `${tokens(input)} input · ${tokens(output)} output`;
/** Tokens in their parts the way the provider reported them, with reasoning after them when it was reported. */
export const split = (input?: number, cached?: number, writes?: number, output?: number, reasoning?: number): string => input === undefined && output === undefined ? "Tokens not reported"
  : [partsWords(partsOf(input, cached, writes, output)), reasoning ? `${tokens(reasoning)} reasoning` : ""].filter(Boolean).join(" · ");
/** How much of the input the provider read from its cache. */
export const hitRate = (group: UsageGroupV1): string => group.cachedInputTokens.value === undefined || !group.inputTokens.value ? "Not reported" : `${Math.round(group.cachedInputTokens.value / group.inputTokens.value * 100)}%`;
export const took = (amount: UsageAmountV1): string => amount.value === undefined ? "None yet" : secs(amount.value);
export const when = (iso: string): string => {
  const at = Date.parse(iso);
  return new Date(at).toDateString() === new Date().toDateString() ? clock(at) : `${dayName(at)}, ${clock(at)}`;
};
/** Calls that failed and calls whose result is unknown, said apart. */
export const trouble = (group: UsageGroupV1): string => [group.failed ? `${number(group.failed)} failed` : "", group.effectUnknown ? `${number(group.effectUnknown)} result unknown` : ""].filter(Boolean).join(" · ");
export const callWords = (group: UsageGroupV1): string => [group.modelCalls ? count(group.modelCalls, "model call") : "", group.toolCalls ? count(group.toolCalls, "tool call") : ""].filter(Boolean).join(" · ");
