import { mayCarryCredential } from "../upstream/http-request.js";

const prefix = "oauth";
/** A machine to machine sign in: the grant is fetched with a client ID and secret, never in a browser. */
const clientPrefix = "oauth_client";

/** Durable, non-secret routing policy for a grant whose pinned spec is hosted elsewhere. */
export const normalizeOAuthAudience = (value: string | undefined): string | undefined => {
  if (value === undefined || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || !mayCarryCredential(url.toString())) return undefined;
    return url.origin;
  } catch { return undefined; }
};

export const oauthAccountLabel = (audience: string | undefined, clientCredentials = false): string | undefined => {
  const kind = clientCredentials ? clientPrefix : prefix;
  if (audience === undefined) return kind;
  const normalized = normalizeOAuthAudience(audience);
  return normalized === undefined || `${kind}:${normalized}`.length > 128 ? undefined : `${kind}:${normalized}`;
};

export const isClientCredentialsAccountLabel = (value: string | undefined): boolean => value === clientPrefix || value?.startsWith(`${clientPrefix}:`) === true;
export const isOAuthAccountLabel = (value: string | undefined): boolean => value === prefix || value?.startsWith(`${prefix}:`) === true || isClientCredentialsAccountLabel(value);

export const oauthDeliveryAudience = (value: string | undefined): string | undefined => {
  if (value === undefined || !isOAuthAccountLabel(value) || value === prefix || value === clientPrefix) return undefined;
  return normalizeOAuthAudience(value.slice(value.indexOf(":") + 1));
};
