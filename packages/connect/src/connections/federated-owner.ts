import type { ConnectionCommandV1, ConnectionPlanV1, ConnectionQueryV1, ConnectionResultV1, ConnectionSnapshotV1, OwnerConfirmationV1 } from "../contracts/types.js";
import type { Connections } from "./index.js";
import { createPlanTombstones } from "../internal/plan-tombstones.js";

export const createFederatedConnections = (local: Connections, enclavis: Connections): Connections => {
  // Which plans Enclavis made. Each stays after its answer, so the same approval sent again gets the answer Enclavis kept.
  // An entry leaves after a while, and only so many stay, so plans never confirmed cannot grow memory.
  const plans = createPlanTombstones<"enclavis">();
  return {
    ...(local.recheck === undefined ? {} : { recheck: local.recheck }),
    snapshot: (query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => query.authorityId === "enclavis" ? enclavis.snapshot(query) : local.snapshot({ authorityId: "local" }),
    prepare: async (command: ConnectionCommandV1, session: string | undefined): Promise<ConnectionPlanV1> => {
      const authority = command.authorityId === "enclavis" ? "enclavis" : "local";
      const plan = await (authority === "enclavis" ? enclavis : local).prepare(command, session);
      if (authority === "enclavis" && plan.status === "ready") plans.set(plan.planId, authority);
      return plan;
    },
    apply: (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => (plans.has(planId) ? enclavis : local).apply(planId, confirmation),
  };
};

