/*
 * OpenID Connect for team sign in, with node:crypto alone. Discovery comes from the issuer's well known
 * address over https, with no redirect followed, and must name the same issuer (Discovery 1.0, 4 and 4.3).
 * The signing keys are kept and fetched again only when a token names a key not seen yet, at most once a
 * while (Core 1.0, 10.1.1). An ID token is checked before anything in it is used (Core 1.0, 3.1.3.7):
 * RS256 or ES256 only, never none and never a shared secret; issuer, audience, authorized party,
 * expiry, not before and nonce.
 */
import { createPublicKey, verify, type JsonWebKey } from "node:crypto";
import { sendOutbound } from "../upstream/http-request.js";
import { TeamRefused } from "./team.js";

const refuse = (text: string): never => { throw new TeamRefused(text); };
const skewSeconds = 60;
const keysRefetchMs = 10_000;
const answerBytes = 256 * 1024;

export interface Provider { readonly issuer: string; readonly authorize: string; readonly token: string; readonly userinfo: string | undefined; readonly jwks: string }

const https = (value: unknown, what: string): string => typeof value === "string" && value.length <= 2048 && /^https:\/\/[^\s#]+$/.test(value) ? value : refuse(`The identity provider's ${what} address is missing or does not use https.`);
const objectOf = (text: string, what: string): Record<string, unknown> => {
  let value: unknown;
  try { value = JSON.parse(text); } catch { value = undefined; }
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : refuse(`The identity provider's ${what} is not readable.`);
};

/** One call to the identity provider through Connect's own outbound path. A redirect is refused, never followed. */
export const askProvider = async (url: string, what: string, form?: Record<string, string>, headers: Record<string, string> = {}): Promise<Record<string, unknown>> => {
  https(url, what);
  let answer: Awaited<ReturnType<typeof sendOutbound>>;
  try {
    answer = await sendOutbound({ url, method: form === undefined ? "GET" : "POST", headers: { accept: "application/json", "user-agent": "enclavis-connect", ...form === undefined ? {} : { "content-type": "application/x-www-form-urlencoded" }, ...headers }, ...form === undefined ? {} : { body: new URLSearchParams(form).toString() }, timeoutMs: 10_000, overallTimeoutMs: 20_000, maximumBytes: answerBytes, requireCheckedAddress: "when_direct" });
  } catch { return refuse(`Connect could not reach the identity provider's ${what}. Invite codes still work.`); }
  if (answer.status >= 300 && answer.status < 400) refuse(`The identity provider's ${what} answered with a redirect. Connect does not follow it.`);
  if (answer.status !== 200) refuse(`The identity provider's ${what} refused, with status ${answer.status}.`);
  return objectOf(answer.body, what);
};

/** The provider's addresses, read from its discovery document, which must name this very issuer. */
export const discover = async (issuer: string): Promise<Provider> => {
  https(issuer, "issuer");
  const found = await askProvider(`${issuer.replace(/\/$/, "")}/.well-known/openid-configuration`, "discovery document");
  if (found.issuer !== issuer) refuse("The identity provider's discovery document names a different issuer. Check the issuer address.");
  return { issuer, authorize: https(found.authorization_endpoint, "sign in"), token: https(found.token_endpoint, "token"), userinfo: found.userinfo_endpoint === undefined ? undefined : https(found.userinfo_endpoint, "account details"), jwks: https(found.jwks_uri, "signing keys") };
};

const kept = new Map<string, { readonly keys: readonly JsonWebKey[]; readonly at: number }>();
const decode = (part: string, what: string): Record<string, unknown> => objectOf(Buffer.from(part, "base64url").toString("utf8"), what);

/** The key that signed this token, fetched again once when the token names one not seen yet. */
const keyFor = async (jwks: string, kid: unknown, kty: string): Promise<JsonWebKey> => {
  const pick = (keys: readonly JsonWebKey[]): JsonWebKey | undefined => {
    const fits = keys.filter((key) => key.kty === kty && (key.use === undefined || key.use === "sig"));
    return kid === undefined ? fits.length === 1 ? fits[0] : undefined : fits.find((key) => key.kid === kid);
  };
  const held = kept.get(jwks);
  const found = held === undefined ? undefined : pick(held.keys);
  if (found !== undefined) return found;
  if (held !== undefined && Date.now() - held.at < keysRefetchMs) return refuse("The sign in was signed with a key the identity provider does not list. Try again in a moment.");
  const fetched = await askProvider(jwks, "signing keys");
  const keys = Array.isArray(fetched.keys) ? fetched.keys.filter((key): key is JsonWebKey => typeof key === "object" && key !== null) : [];
  kept.set(jwks, { keys, at: Date.now() });
  return pick(keys) ?? refuse("The sign in was signed with a key the identity provider does not list.");
};

/** The claims of an ID token that passed every check, for this client and this nonce. */
export const verifiedIdToken = async (provider: Provider, clientId: string, token: unknown, nonce: string): Promise<Record<string, unknown>> => {
  const parts = typeof token === "string" && token.length <= 65_536 ? token.split(".") : [];
  if (parts.length !== 3) refuse("The identity provider sent no sign in token.");
  const [head, body, signature] = parts as [string, string, string];
  const header = decode(head, "sign in token");
  if (header.alg !== "RS256" && header.alg !== "ES256") refuse(header.alg === "none" ? "The sign in token is not signed. Connect refuses it." : "The sign in token uses a signing method Connect does not accept. Use RS256 or ES256.");
  const jwk = await keyFor(provider.jwks, header.kid, header.alg === "RS256" ? "RSA" : "EC");
  if (jwk.alg !== undefined && jwk.alg !== header.alg) refuse("The sign in token's signing method does not match its key.");
  let good = false;
  try { const key = createPublicKey({ key: jwk, format: "jwk" }); good = verify("sha256", Buffer.from(`${head}.${body}`), header.alg === "ES256" ? { key, dsaEncoding: "ieee-p1363" } : key, Buffer.from(signature, "base64url")); } catch { good = false; }
  if (!good) refuse("The sign in token's signature does not check.");
  const claims = decode(body, "sign in token");
  const now = Date.now() / 1000;
  const audiences = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (claims.iss !== provider.issuer) refuse("The sign in token was made by a different issuer.");
  if (!audiences.includes(clientId)) refuse("The sign in token was made for a different application.");
  if (claims.azp !== undefined ? claims.azp !== clientId : audiences.length > 1) refuse("The sign in token was made for a different application.");
  if (typeof claims.exp !== "number" || now > claims.exp + skewSeconds) refuse("The sign in token has expired. Sign in again.");
  if (typeof claims.iat !== "number" || claims.nbf !== undefined && (typeof claims.nbf !== "number" || now < claims.nbf - skewSeconds)) refuse("The sign in token is not valid yet. Check this computer's clock.");
  if (claims.nonce !== nonce) refuse("The sign in token was made for another sign in or another device.");
  if (typeof claims.sub !== "string" || claims.sub.length < 1 || claims.sub.length > 255) refuse("The sign in token names no person.");
  return claims;
};
