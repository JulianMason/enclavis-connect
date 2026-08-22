import type { Catalogue } from "../../catalogue/index.js";
import { createApprovalResume } from "../../contracts/validation.js";
import type { CommandResponse } from "./connection-commands.js";

const json = (status: number, value: unknown): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const record = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** The Desktop/browser may choose, but only the catalogue may settle an approval. */
export const handleInvocationResume = async (catalogue: Catalogue, raw: string): Promise<CommandResponse> => {
  let value: unknown;
  try { value = JSON.parse(raw) as unknown; } catch { return json(400, { error: "invalid_invocation_approval" }); }
  if (!record(value) || !/^[0-9a-f]{64}$/.test(String(value.invocationId)) || !/^[0-9a-f]{64}$/.test(String(value.continuationId)) || (value.decision !== "approve" && value.decision !== "deny")) return json(400, { error: "invalid_invocation_approval" });
  const invocationId = value.invocationId as string;
  const continuationId = value.continuationId as string;
  return json(200, await catalogue.resume({ schema: "ResumeRequestV1", invocationId, continuationId, completion: createApprovalResume({ invocationId, continuationId, decision: value.decision }) }));
};
