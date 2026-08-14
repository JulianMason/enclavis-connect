import { createHash } from "node:crypto";
import type { OwnerConfirmationV1, OwnerDecisionV1, ProductProjectionV1 } from "./types.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const canonicalDecision = (planId: string, planDigest: string, decision: OwnerDecisionV1, confirmationContext: string): string =>
  JSON.stringify({ planId, planDigest, decision, confirmationContext });

/** The sole constructor for content-bound owner confirmation. */
export const createOwnerConfirmation = (input: {
  readonly planId: string;
  readonly planDigest: string;
  readonly decision: OwnerDecisionV1;
  readonly confirmationContext: string;
  readonly confirmedAt: string;
}): OwnerConfirmationV1 => ({
  schema: "OwnerConfirmationV1",
  ...input,
  decisionDigest: digest(canonicalDecision(input.planId, input.planDigest, input.decision, input.confirmationContext)),
});

export const validateOwnerConfirmation = (confirmation: OwnerConfirmationV1): boolean =>
  confirmation.schema === "OwnerConfirmationV1" && /^[0-9a-f]{64}$/.test(confirmation.planDigest) &&
  confirmation.decisionDigest === digest(canonicalDecision(confirmation.planId, confirmation.planDigest, confirmation.decision, confirmation.confirmationContext));

/** Runtime boundary validation for JSON/control responses. */
export const validateProductProjection = (projection: ProductProjectionV1): boolean => {
  const connectionsEmpty = projection.connections.status === "empty";
  const catalogueEmpty = projection.catalogue.status === "empty";
  const agentsEmpty = projection.agentAccess.status === "empty";
  const empty = connectionsEmpty && catalogueEmpty && agentsEmpty;
  const connectionItems = projection.connections.models.length + projection.connections.toolSources.length;
  const catalogueItems = projection.catalogue.models.length + projection.catalogue.tools.length;
  if (connectionsEmpty && (projection.connections.generation !== 0 || connectionItems !== 0)) return false;
  if (!connectionsEmpty && (projection.connections.generation < 1 || connectionItems === 0)) return false;
  if (catalogueEmpty && (projection.catalogue.authorityRevision !== 0 || catalogueItems !== 0)) return false;
  if (!catalogueEmpty && (projection.catalogue.authorityRevision < 1 || catalogueItems === 0)) return false;
  if (agentsEmpty && projection.agentAccess.agents.length !== 0) return false;
  if (!agentsEmpty && projection.agentAccess.agents.length === 0) return false;
  if (projection.daemon.status === "healthy" && projection.daemon.mode !== (empty ? "empty" : "active")) return false;
  if (projection.daemon.status === "degraded" && projection.daemon.mode !== "degraded") return false;
  return true;
};
