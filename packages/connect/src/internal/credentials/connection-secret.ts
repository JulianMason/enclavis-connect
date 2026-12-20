import { credentialLocator, type CredentialStore } from "./os-credential-store.js";
import { isOAuthAccountLabel } from "./oauth-audience.js";
import { cloudAddressRefusal, cloudBearer, cloudConnectionOf } from "./cloud-lease.js";

type CredentialRow = { readonly connectionId: string; readonly label?: string; readonly generation: number; readonly credentialKind: "api_key" | "none"; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined };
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

/**
 * The bearer for one tool call to target. A connection the Enclavis team cloud offered takes a leased access
 * token, only for an address under the offer's apiBases, or a plain line saying why there is none. Every
 * other connection reads its stored credential.
 */
export const readCallCredential = async (credentials: CredentialStore, connection: CredentialRow, target: string | undefined): Promise<{ readonly secret: string | undefined; readonly refused?: string }> => {
  const cloud = cloudConnectionOf(connection.accountLabel);
  if (cloud === undefined) return { secret: (await readConnectionCredential(credentials, connection)).secret };
  const refused = cloudAddressRefusal(cloud, connection.label ?? "", target ?? "");
  if (refused !== undefined) return { secret: undefined, refused };
  const bearer = await cloudBearer(cloud, connection.label ?? "");
  return "secret" in bearer ? { secret: bearer.secret } : { secret: undefined, refused: bearer.refused };
};

export const needsConnectionSecret = (connection: CredentialRow): boolean => connection.credentialKind === "api_key";
