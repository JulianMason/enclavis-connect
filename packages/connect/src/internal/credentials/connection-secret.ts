import { credentialLocator, type CredentialStore } from "./os-credential-store.js";
import { isOAuthAccountLabel } from "./oauth-audience.js";

type CredentialRow = { readonly connectionId: string; readonly generation: number; readonly credentialKind: "api_key" | "none"; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined };
export interface ConnectionCredential { readonly secret: string | undefined; readonly accountId: string | undefined }

/**
 * Reads one connection's current outbound bearer material. OAuth grants are
 * stored as an opaque JSON record in the same OS credential namespace, while
 * API keys remain raw. Neither format escapes this private seam. signedIn reads a grant's signed in
 * token instead of its model key, for a plan read that takes the token the key was minted from.
 */
export const readConnectionCredential = async (credentials: CredentialStore, connection: CredentialRow, signedIn = false): Promise<ConnectionCredential> => {
  if (connection.credentialKind !== "api_key" || connection.credentialLocator === undefined) return { secret: undefined, accountId: undefined };
  const apiKey = credentialLocator(connection.connectionId, "api_key", connection.generation);
  const oauthGrant = credentialLocator(connection.connectionId, "oauth_grant", connection.generation);
  const oauth = isOAuthAccountLabel(connection.accountLabel);
  // C2 OAuth grants get their own credential kind. The legacy api-key account
  // remains readable only for old OAuth rows that Connect itself created.
  const locator = oauth && connection.credentialLocator === oauthGrant.account ? oauthGrant
    : connection.credentialLocator === apiKey.account ? apiKey
      : undefined;
  if (locator === undefined) return { secret: undefined, accountId: undefined };
  const stored = await credentials.read(locator);
  if (!oauth) return { secret: stored, accountId: undefined };
  try {
    const grant = JSON.parse(stored ?? "{}") as { accessToken?: unknown; refreshToken?: unknown; accountId?: unknown };
    const bearer = signedIn ? grant.refreshToken : grant.accessToken;
    return { secret: typeof bearer === "string" && bearer.length > 0 ? bearer : undefined, accountId: typeof grant.accountId === "string" && /^[A-Za-z0-9._:-]{1,512}$/.test(grant.accountId) ? grant.accountId : undefined };
  } catch { return { secret: undefined, accountId: undefined }; }
};

export const readConnectionSecret = async (credentials: CredentialStore, connection: CredentialRow): Promise<string | undefined> => (await readConnectionCredential(credentials, connection)).secret;

export const needsConnectionSecret = (connection: CredentialRow): boolean => connection.credentialKind === "api_key";
