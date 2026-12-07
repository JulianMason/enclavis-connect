import type { ControlStatusV1, HarnessSignInV1 } from "../../../../packages/connect/src/contracts/types";
import { addFoundSignIn } from "../../../../packages/connect/src/contracts/set-up";
import { envelope } from "./change";
import type { ControlTransport } from "./types";

export type FoundSignIn = HarnessSignInV1;

/** The plan sign ins harnesses on this Mac hold that no model uses yet. Never a token. */
export const foundPlanSignIns = (status: ControlStatusV1 | null | undefined): readonly FoundSignIn[] => status?.product.connections.harnessSignIns ?? [];

/**
 * Uses each found sign in as a model source, one after another, through the
 * same core step the one press set up runs. Answers, per source, why it was
 * not added; an empty map means all were.
 */
export const connectFoundSignIns = async (transport: ControlTransport, found: readonly FoundSignIn[]): Promise<ReadonlyMap<string, string>> => {
  const refused = new Map<string, string>();
  for (const item of found) {
    const change = await addFoundSignIn((actionId, operation, input) => transport.action(envelope(actionId, operation, input)), item);
    if (change.state !== "done") refused.set(item.source, change.said ?? "Connect could not add this sign in. Try again.");
  }
  return refused;
};
