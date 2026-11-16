import type { ControlStatusV1, RuntimeIdentityBindingV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import { connectPaused, listHeldRemovals } from "../persistence/connect-hold-store.js";
import type { ProductProjection } from "../projection/product-projection.js";
import type { Catalogue } from "../../catalogue/index.js";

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
  const product = await projection.snapshot();
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  const localApprovals = listPendingInvocationApprovals(database.database);
  const hostedApprovals = catalogue === undefined ? [] : await catalogue.inspect({ schema: "InvocationInspectRequestV1", authorityId: "enclavis" }).then((inspection) => inspection.continuations.map((continuation) => ({ ...continuation, authorityId: "enclavis" as const }))).catch(() => []);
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
    held: listHeldRemovals(database.database).map(({ actionId: _actionId, input: _input, ...shown }) => shown),
  };
};
