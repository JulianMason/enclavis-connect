import type { ControlStatusV1, RuntimeIdentityBindingV1 } from "../../contracts/types.js";
import { validateProductProjection } from "../../contracts/validation.js";
import { inspectCredentialStore } from "../credentials/store-status.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { listPendingInvocationApprovals } from "../persistence/invocation-store.js";
import type { ProductProjection } from "../projection/product-projection.js";

/** Where an attached agent sends its model calls. Metadata, never a secret. */
export interface AgentOrigin { readonly origin: string }

/** The one browser fact a status projection needs; server ownership stays outside this module. */
export interface BrowserOrigin { readonly origin: string; readonly runtimeIdentity: () => RuntimeIdentityBindingV1 }

export const createControlStatus = async (
  projection: ProductProjection,
  database: OwnerDatabase,
  browser: BrowserOrigin,
  agent: AgentOrigin,
): Promise<ControlStatusV1> => {
  const product = await projection.snapshot();
  if (!validateProductProjection(product)) throw new Error("daemon projection violated ProductProjectionV1 invariants");
  return {
    schema: "ControlStatusV1",
    product,
    database: { owner: "connectd", schemaVersion: database.schemaVersion },
    credentialStore: inspectCredentialStore(),
    browser: { origin: browser.origin, transport: "authenticated-same-origin" },
    runtimeIdentity: browser.runtimeIdentity(),
    agent: { modelOrigin: agent.origin, transport: "loopback-grant" },
    pendingApprovals: listPendingInvocationApprovals(database.database),
  };
};
