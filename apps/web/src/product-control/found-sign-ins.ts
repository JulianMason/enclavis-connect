import type { ControlStatusV1, HarnessSignInV1 } from "../../../../packages/connect/src/contracts/types";
import { envelope, record } from "./change";
import { planRefusal } from "./plain";
import type { ControlTransport } from "./types";

export type FoundSignIn = HarnessSignInV1;

/** The plan sign ins harnesses on this Mac hold that no model uses yet. Never a token. */
export const foundPlanSignIns = (status: ControlStatusV1 | null | undefined): readonly FoundSignIn[] => status?.product.connections.harnessSignIns ?? [];

/**
 * Uses each found sign in as a model source, one after another, the way Add
 * does: Connect plans it, then the person's press approves it. Answers, per
 * source, why it was not added; an empty map means all were.
 */
export const connectFoundSignIns = async (transport: ControlTransport, found: readonly FoundSignIn[]): Promise<ReadonlyMap<string, string>> => {
  const refused = new Map<string, string>();
  for (const item of found) {
    try {
      const plan = record(await transport.action(envelope("connections.add", "prepare", { kind: "add_model", authorityId: "local", provider: item.provider, endpoint: item.endpoint, credential: { kind: "harness_sign_in", source: item.source } })));
      if (plan?.status !== "ready") { refused.set(item.source, typeof plan?.cause === "string" ? `${plan.cause} ${plan.fix ?? ""}`.trim() : planRefusal(String(plan?.reason ?? "apply_failed"), undefined, false)); continue; }
      const result = record(await transport.action(envelope("connections.add", "commit", { planId: plan.planId, planDigest: plan.planDigest, decision: "approve" })));
      if (result?.status !== "applied") refused.set(item.source, planRefusal(String(result?.reason ?? "apply_failed"), typeof result?.detail === "string" ? result.detail : undefined, false));
    } catch (error) {
      refused.set(item.source, error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.");
    }
  }
  return refused;
};
