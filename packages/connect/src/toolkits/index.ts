import type { OwnerConfirmationV1, ToolkitCommandV1, ToolkitPlanV1, ToolkitQueryV1, ToolkitResultV1, ToolkitSnapshotV1 } from "../contracts/types.js";

/** The sole public owner of named, immutable tool-selection and policy generations. */
export interface Toolkits {
  snapshot(query: ToolkitQueryV1): Promise<ToolkitSnapshotV1>;
  /** `session` names the owner session asking. Its newer plan for the same subject withdraws its older open one. */
  prepare(command: ToolkitCommandV1, session: string | undefined): Promise<ToolkitPlanV1>;
  apply(planId: string, confirmation: OwnerConfirmationV1): Promise<ToolkitResultV1>;
}
