import type { ControlStatusV1, RuntimeIdentityBindingV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import { connectPaused, listHeldRemovals } from "../persistence/connect-hold-store.js";
import { connectionsHoldingSends, listHeldCalls } from "../persistence/held-call-store.js";
import { listToolScopes } from "../persistence/tool-scope-store.js";
import { connectionNotes } from "../persistence/tool-connection-store.js";
import { waitingBuiltTools } from "../persistence/built-tool-store.js";
import { schedulesNeedingYou } from "../persistence/schedule-store.js";
import type { ProductProjection } from "../projection/product-projection.js";
import type { Catalogue } from "../../catalogue/index.js";
import { approvalRulesShown, withApprovalCards } from "./approval-cards.js";

/** Where an attached agent sends its model calls. Metadata, never a secret. */
export interface AgentOrigin { readonly origin: string }

/** The one browser fact a status projection needs; server ownership stays outside this module. */
export interface BrowserOrigin { readonly origin: string; readonly runtimeIdentity: () => RuntimeIdentityBindingV1 }

export const createControlStatus = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  browser: BrowserOrigin,
  agent: AgentOrigin,
  catalogue?: Catalogue,
): Promise<ControlStatusV1> => {
  // Signed in, both may wait on Enclavis, so they share one wait. Signed out, neither leaves this Mac.
  const [product, hostedApprovals] = await Promise.all([
    projection.snapshot(),
    catalogue === undefined ? [] : catalogue.inspect({ schema: "InvocationInspectRequestV1", authorityId: "enclavis" }).then((inspection) => inspection.continuations.map((continuation) => ({ ...continuation, authorityId: "enclavis" as const }))).catch(() => []),
  ]);
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  const localApprovals = withApprovalCards(database.database, listPendingInvocationApprovals(database.database));
  return {
    schema: "ControlStatusV1",
    product,
    database: { owner: "connectd", schemaVersion: database.schemaVersion },
    credentialStore: await inspectCredentialStore(),
    browser: { origin: browser.origin, transport: "authenticated-same-origin" },
    runtimeIdentity: browser.runtimeIdentity(),
    agent: { modelOrigin: agent.origin, transport: "loopback-grant" },
    pendingApprovals: [...localApprovals, ...hostedApprovals],
    paused: connectPaused(database.database),
    approvalRules: approvalRulesShown(database.database),
    held: listHeldRemovals(database.database).map(({ actionId: _actionId, input: _input, ...shown }) => shown),
    heldCalls: listHeldCalls(database.database),
    holdingSends: connectionsHoldingSends(database.database),
    toolScopes: listToolScopes(database.database),
    connectionNotes: connectionNotes(database.database),
    builtToolsWaiting: waitingBuiltTools(database.database),
    schedulesNeedingYou: schedulesNeedingYou(database.database),
  };
};
