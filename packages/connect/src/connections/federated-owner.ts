import type { ConnectionCommandV1, ConnectionPlanV1, ConnectionQueryV1, ConnectionResultV1, ConnectionSnapshotV1, OwnerConfirmationV1 } from "../contracts/types.js";
import type { Connections } from "./index.js";
import { createPlanTombstones } from "../internal/plan-tombstones.js";

export const createFederatedConnections = (local: Connections, enclavis: Connections): Connections => {
  // Which owner made a plan, kept only a while, so plans never confirmed cannot grow memory.
  const plans = createPlanTombstones<"local" | "enclavis">();
  return {
    ...(local.recheck === undefined ? {} : { recheck: local.recheck }),
    snapshot: (query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => query.authorityId === "enclavis" ? enclavis.snapshot(query) : local.snapshot({ authorityId: "local" }),
    prepare: async (command: ConnectionCommandV1, session: string | undefined): Promise<ConnectionPlanV1> => {
      const authority = command.authorityId === "enclavis" ? "enclavis" : "local";
      const plan = await (authority === "enclavis" ? enclavis : local).prepare(command, session);
      if (plan.status === "ready") plans.set(plan.planId, authority);
      return plan;
    },
    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => {
      const authority = plans.get(planId) ?? "local";
      const result = await (authority === "enclavis" ? enclavis : local).apply(planId, confirmation);
      // A confirmation that does not match leaves the plan with its owner, so the window that made it can still confirm it.
      if (result.status !== "authorization_pending" && (result.status !== "rejected" || (result.reason !== "generation_conflict" && result.reason !== "invalid_confirmation"))) plans.delete(planId);
      return result;
    },
  };
};

