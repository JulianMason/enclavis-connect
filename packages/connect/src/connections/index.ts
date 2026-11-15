import type {
  ConnectionCommandV1,
  ConnectionPlanV1,
  ConnectionQueryV1,
  ConnectionRecheckV1,
  ConnectionResultV1,
  ConnectionSnapshotV1,
  OwnerConfirmationV1,
} from "../contracts/types.js";

export interface Connections {
  snapshot(query: ConnectionQueryV1): Promise<ConnectionSnapshotV1>;
  /** `session` names the owner session asking. Its newer plan for the same change withdraws its older open one. */
  prepare(command: ConnectionCommandV1, session: string | undefined): Promise<ConnectionPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1>;
  /** Asks one connection's upstream now. Only the local owner checks upstreams. Undefined when the owner has no such connection. */
  recheck?(connectionId: string): Promise<ConnectionRecheckV1 | undefined>;
}
