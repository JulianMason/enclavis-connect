import type { OAuthClientSetupV1 } from "../../contracts/types.js";

/**
 * The user scopes Slack's hosted MCP server lists in its metadata, as read on 2026-12-04. The manifest takes the
 * scopes the server lists when Connect has read them; this list stands in only when it has not.
 */
const slackMcpUserScopes = ["canvases:read", "canvases:write", "channels:history", "channels:read", "channels:write", "chat:write", "emoji:read", "files:read", "files:write", "groups:history", "groups:read", "groups:write", "im:history", "im:read", "im:write", "lists:read", "lists:write", "mpim:history", "mpim:read", "mpim:write", "reactions:read", "reactions:write", "search:read.files", "search:read.im", "search:read.mpim", "search:read.private", "search:read.public", "search:read.users", "users:read", "users:read.email"];

/**
 * Slack makes a ready app from a manifest in the link: this callback, these user scopes, MCP access on, and PKCE on,
 * which Slack needs before it takes a callback on localhost. PKCE makes the app a public client for good.
 */
export const slackAppAddress = (callback: string, scopes: readonly string[] = []): string => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify({
  display_information: { name: "Enclavis Connect" },
  oauth_config: { redirect_urls: [callback], scopes: { user: scopes.length > 0 ? scopes : slackMcpUserScopes }, pkce_enabled: true },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false, is_mcp_enabled: true },
}))}`;

const hostOf = (address: string | undefined): string | undefined => { try { return address === undefined ? undefined : new URL(address).hostname.toLowerCase(); } catch { return undefined; } };
const under = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** What the owner needs to register their own app, picked by the provider any of these addresses belongs to, with the scopes the sign in asks for. */
export const clientSetupFor = (addresses: readonly (string | undefined)[], host: string, callback: string, scopes: readonly string[]): OAuthClientSetupV1 => {
  const hosts = addresses.map(hostOf).filter((value): value is string => value !== undefined);
  if (hosts.some((value) => under(value, "slack.com"))) return { guide: "slack", host, callback, createAddress: slackAppAddress(callback, scopes) };
  if (hosts.some((value) => under(value, "google.com") || under(value, "googleapis.com"))) return { guide: "google", host, callback, createAddress: "https://console.cloud.google.com/apis/credentials/oauthclient" };
  return { guide: "other", host, callback };
};

/** Google's sign in server, which serves every API published as a Discovery document under googleapis.com. */
export const googleIssuer = "https://accounts.google.com";
/** A refresh token comes back only for offline access, and again only when consent is asked each time. */
export const googleAuthorizationParameters = { access_type: "offline", prompt: "consent" } as const;

const blocked = (scope: string): boolean => ["chat.bot", "chat.import", "keep", "keep.readonly"].some((name) => scope === `https://www.googleapis.com/auth/${name}`) || scope.startsWith("https://www.googleapis.com/auth/chat.app.");
const broad: readonly (readonly [string, string])[] = [["https://mail.google.com/", "https://www.googleapis.com/auth/gmail."], ["https://www.googleapis.com/auth/calendar", "https://www.googleapis.com/auth/calendar."], ["https://www.googleapis.com/auth/drive", "https://www.googleapis.com/auth/drive."]];

/**
 * The scopes a Discovery document declares, merged and made as few as Google allows: a broad scope stands in
 * for the narrow ones under it, a read only scope goes when its full scope is asked, and scopes Google never
 * grants a person are left out.
 */
export const compactGoogleScopes = (scopes: readonly string[]): readonly string[] => {
  const present = new Set(scopes.map((scope) => scope.trim()).filter((scope) => scope.length > 0 && !blocked(scope)));
  return [...present].filter((scope) => !broad.some(([wide, prefix]) => scope !== wide && present.has(wide) && scope.startsWith(prefix)) && !(scope.endsWith(".readonly") && present.has(scope.slice(0, -".readonly".length))));
};
