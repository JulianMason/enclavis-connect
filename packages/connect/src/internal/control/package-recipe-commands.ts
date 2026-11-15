import { randomUUID } from "node:crypto";
import type { ConnectionCredentialInputV1, ConnectionPlanV1, PackageRecipeIdentityV1 } from "../../contracts/types.js";
import type { Connections } from "../../connections/index.js";
import type { Packages } from "../../packages/index.js";
import { parseConnectionCredential } from "./connection-commands.js";
import type { CommandResponse } from "./connection-commands.js";

const json = (status: number, value: ConnectionPlanV1): CommandResponse => ({ status, body: `${JSON.stringify(value)}\n` });
const rejected = (reason: "invalid_command" | "conflict"): CommandResponse => json(200, { schema: "ConnectionPlanV1", planId: randomUUID(), status: "rejected", reason });
interface PackageRecipeWire { readonly packageId?: string; readonly revision?: number; readonly contributionId?: string; readonly credential?: unknown; readonly source?: unknown; readonly protocol?: unknown; readonly label?: unknown }
const text = (value: string | undefined): value is string => value !== undefined && value.length > 0;
const integer = (value: number | undefined): value is number => Number.isSafeInteger(value);

export const parsePackageRecipeReference = (raw: string): { readonly reference: PackageRecipeIdentityV1; readonly credential: ConnectionCredentialInputV1 } | undefined => {
  let value: unknown;
  try { value = JSON.parse(raw); } catch { return undefined; }
  if (value === null || Array.isArray(value) || Object(value) !== value) return undefined;
  // SAFETY: JSON null, arrays, and primitives are rejected above; the parser
  // below validates every Package identity field and credential separately.
  const typed = value as PackageRecipeWire;
  if (!text(typed.packageId) || !text(typed.contributionId) || !integer(typed.revision) || typed.revision < 1 || typed.source !== undefined || typed.protocol !== undefined || typed.label !== undefined) return undefined;
  const credential = parseConnectionCredential(typed.credential);
  if (credential === undefined) return undefined;
  return { reference: { packageId: typed.packageId, revision: typed.revision, contributionId: typed.contributionId }, credential };
};

export const handlePackageRecipePrepare = async (packages: Packages, connections: Connections, raw: string, session: string | undefined): Promise<CommandResponse> => {
  const parsed = parsePackageRecipeReference(raw);
  if (parsed === undefined) return rejected("invalid_command");
  const recipe = packages.resolveRecipe === undefined ? undefined : packages.resolveRecipe(parsed.reference);
  if (recipe === undefined) return rejected("conflict");
  return json(200, await connections.prepare({ kind: "add_tool_source", protocol: recipe.protocol, source: recipe.source, label: recipe.label, credential: parsed.credential }, session));
};
