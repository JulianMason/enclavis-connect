import { harnessQuestions } from "../agents/harness-questions.js";
import type { ControlStatusV1, PendingInvocationApprovalV1, RuntimeIdentityBindingV1 } from "../../contracts/types.js";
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
import { waitingSignIns } from "../agents/oauth-server.js";
import type { ProductProjection } from "../projection/product-projection.js";
import type { Catalogue } from "../../catalogue/index.js";
import { approvalRulesShown, withApprovalCards } from "./approval-cards.js";
import { listWaitingItems } from "./waiting-items.js";
import { withoutWaitingOnEnclavis } from "../adapters/enclavis/enclavis-authority-adapter.js";
import { codeRunnerContainment } from "../conductor/conductor-runtime-loader.js";

/** Where an attached agent sends its model calls. Metadata, never a secret. */
export interface AgentOrigin { readonly origin: string }

/** The one browser fact a status projection needs; server ownership stays outside this module. */
export interface BrowserOrigin { readonly origin: string; readonly runtimeIdentity: () => RuntimeIdentityBindingV1 }

/** The approvals Enclavis holds for this account. Signed out, or when Enclavis does not answer, there are none. */
export const readHostedApprovals = (catalogue: Catalogue | undefined): Promise<readonly PendingInvocationApprovalV1[]> => catalogue === undefined
  ? Promise.resolve([])
  : catalogue.inspect({ schema: "InvocationInspectRequestV1", authorityId: "enclavis" }).then((inspection) => inspection.continuations.map((continuation) => ({ ...continuation, authorityId: "enclavis" as const }))).catch(() => []);

export const createControlStatus = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  browser: BrowserOrigin,
  agent: AgentOrigin,
  catalogue?: Catalogue,
): Promise<ControlStatusV1> => {
  // Neither waits on Enclavis: its parts show what Connect last heard, or say they are not known yet.
  const [product, hostedApprovals] = await withoutWaitingOnEnclavis(() => Promise.all([
    projection.snapshot(),
    readHostedApprovals(catalogue),
  ]));
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  const localApprovals = withApprovalCards(database.database, listPendingInvocationApprovals(database.database, true));
  return {
    schema: "ControlStatusV1",
    product,
    database: { owner: "connectd", schemaVersion: database.schemaVersion },
    credentialStore: await inspectCredentialStore(),
    browser: { origin: browser.origin, transport: "authenticated-same-origin" },
    runtimeIdentity: browser.runtimeIdentity(),
    agent: { modelOrigin: agent.origin, transport: "loopback-grant" },
    pendingApprovals: [...localApprovals, ...hostedApprovals],
    waiting: listWaitingItems(database.database),
    questions: harnessQuestions(),
    paused: connectPaused(database.database),
    approvalRules: approvalRulesShown(database.database),
    held: listHeldRemovals(database.database).map(({ actionId: _actionId, input: _input, ...shown }) => shown),
    heldCalls: listHeldCalls(database.database),
    holdingSends: connectionsHoldingSends(database.database),
    toolScopes: listToolScopes(database.database),
    connectionNotes: connectionNotes(database.database),
    builtToolsWaiting: waitingBuiltTools(database.database),
    schedulesNeedingYou: schedulesNeedingYou(database.database),
    signIns: waitingSignIns(),
    codeRunner: await codeRunnerContainment(),
  };
};
