import { mayCarryCredential } from "../upstream/http-request.js";

const prefix = "oauth";

/** Durable, non-secret routing policy for a grant whose pinned spec is hosted elsewhere. */
export const normalizeOAuthAudience = (value: string | undefined): string | undefined => {
  if (value === undefined || value.length === 0 || value.length > 2048) return undefined;
  try {
    const url = new URL(value);
    if (url.username || url.password || url.pathname !== "/" || url.search || url.hash || !mayCarryCredential(url.toString())) return undefined;
    return url.origin;
  } catch { return undefined; }
};

export const oauthAccountLabel = (audience: string | undefined): string | undefined => {
  if (audience === undefined) return prefix;
  const normalized = normalizeOAuthAudience(audience);
  return normalized === undefined || `${prefix}:${normalized}`.length > 128 ? undefined : `${prefix}:${normalized}`;
};

export const isOAuthAccountLabel = (value: string | undefined): boolean => value === prefix || value?.startsWith(`${prefix}:`) === true;

export const oauthDeliveryAudience = (value: string | undefined): string | undefined => {
  if (value === undefined || !isOAuthAccountLabel(value) || value === prefix) return undefined;
  return normalizeOAuthAudience(value.slice(`${prefix}:`.length));
};
