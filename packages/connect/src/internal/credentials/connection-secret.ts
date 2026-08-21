import { credentialLocator, type CredentialStore } from "./os-credential-store.js";
import { isOAuthAccountLabel } from "./oauth-audience.js";

type CredentialRow = { readonly connectionId: string; readonly generation: number; readonly credentialKind: "api_key" | "none"; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined };

/**
 * Reads one connection's current outbound bearer material. OAuth grants are
 * stored as an opaque JSON record in the same OS credential namespace, while
 * API keys remain raw. Neither format escapes this private seam.
 */
export const readConnectionSecret = async (credentials: CredentialStore, connection: CredentialRow): Promise<string | undefined> => {
  if (connection.credentialKind !== "api_key" || connection.credentialLocator === undefined) return undefined;
  const stored = await credentials.read(credentialLocator(connection.connectionId, "api_key", connection.generation));
  if (!isOAuthAccountLabel(connection.accountLabel)) return stored;
  try {
    const grant = JSON.parse(stored ?? "{}") as { accessToken?: unknown };
    return typeof grant.accessToken === "string" && grant.accessToken.length > 0 ? grant.accessToken : undefined;
  } catch { return undefined; }
};

export const needsConnectionSecret = (connection: CredentialRow): boolean => connection.credentialKind === "api_key";
