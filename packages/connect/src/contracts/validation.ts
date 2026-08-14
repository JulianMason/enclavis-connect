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

const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

export const validateOwnerConfirmation = (input: unknown): input is OwnerConfirmationV1 => {
  if (!record(input) || input.schema !== "OwnerConfirmationV1" || typeof input.planId !== "string" || typeof input.planDigest !== "string" || !/^[0-9a-f]{64}$/.test(input.planDigest) || !["approve", "deny"].includes(String(input.decision)) || typeof input.confirmationContext !== "string" || typeof input.confirmedAt !== "string" || typeof input.decisionDigest !== "string") return false;
  return input.decisionDigest === digest(canonicalDecision(input.planId, input.planDigest, input.decision as OwnerDecisionV1, input.confirmationContext));
};

/** Runtime boundary validation for JSON/control responses. */
export const validateProductProjection = (input: unknown): input is ProductProjectionV1 => {
  if (!record(input) || input.schema !== "ProductProjectionV1" || !record(input.daemon) || !record(input.connections) || !record(input.catalogue) || !record(input.agentAccess)) return false;
  const projection = input as unknown as ProductProjectionV1;
  const connectionsEmpty = projection.connections.status === "empty";
  const catalogueEmpty = projection.catalogue.status === "empty";
  const agentsEmpty = projection.agentAccess.status === "empty";
  const empty = connectionsEmpty && catalogueEmpty && agentsEmpty;
  const connectionItems = projection.connections.models.length + projection.connections.toolSources.length;
  const catalogueItems = projection.catalogue.models.length + projection.catalogue.tools.length;
  if (!Array.isArray(projection.connections.models) || !Array.isArray(projection.connections.toolSources) || !Array.isArray(projection.catalogue.models) || !Array.isArray(projection.catalogue.tools) || !Array.isArray(projection.agentAccess.agents)) return false;
  if (connectionsEmpty && (projection.connections.generation !== 0 || connectionItems !== 0)) return false;
  if (!connectionsEmpty && (!Number.isInteger(projection.connections.generation) || projection.connections.generation < 1 || connectionItems === 0)) return false;
  if (catalogueEmpty && (projection.catalogue.authorityRevision !== 0 || catalogueItems !== 0)) return false;
  if (!catalogueEmpty && (!Number.isInteger(projection.catalogue.authorityRevision) || projection.catalogue.authorityRevision < 1 || catalogueItems === 0)) return false;
  if (agentsEmpty && projection.agentAccess.agents.length !== 0) return false;
  if (!agentsEmpty && projection.agentAccess.agents.length === 0) return false;
  if (!["empty", "ready", "degraded"].includes(projection.connections.status) || !["empty", "ready", "degraded"].includes(projection.catalogue.status) || !["empty", "ready", "degraded"].includes(projection.agentAccess.status)) return false;
  if (projection.daemon.status === "healthy" && projection.daemon.mode !== (empty ? "empty" : "active")) return false;
  if (projection.daemon.status === "degraded" && projection.daemon.mode !== "degraded") return false;
  return true;
};
