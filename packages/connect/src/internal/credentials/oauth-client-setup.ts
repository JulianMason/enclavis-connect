import type { OAuthClientSetupV1 } from "../../contracts/types.js";

/** The user scopes Slack's hosted MCP server serves, as in the app manifest Slack documents for it. */
const slackMcpUserScopes = ["search:read.public", "search:read.private", "search:read.mpim", "search:read.im", "search:read.files", "search:read.users", "chat:write", "channels:history", "groups:history", "mpim:history", "im:history", "canvases:read", "canvases:write", "users:read", "users:read.email", "reactions:write", "reactions:read", "emoji:read", "files:read", "channels:write", "groups:write", "im:write", "mpim:write", "channels:read", "groups:read", "mpim:read"];

/** Slack makes a ready app from a manifest in the link: this callback, these user scopes, and MCP access on. */
export const slackAppAddress = (callback: string): string => `https://api.slack.com/apps?new_app=1&manifest_json=${encodeURIComponent(JSON.stringify({
  display_information: { name: "Enclavis Connect" },
  oauth_config: { redirect_urls: [callback], scopes: { user: slackMcpUserScopes } },
  settings: { org_deploy_enabled: false, socket_mode_enabled: false, token_rotation_enabled: false, is_mcp_enabled: true },
}))}`;

const hostOf = (address: string | undefined): string | undefined => { try { return address === undefined ? undefined : new URL(address).hostname.toLowerCase(); } catch { return undefined; } };
const under = (host: string, domain: string): boolean => host === domain || host.endsWith(`.${domain}`);

/** What the owner needs to register their own app, picked by the provider any of these addresses belongs to. */
export const clientSetupFor = (addresses: readonly (string | undefined)[], host: string, callback: string): OAuthClientSetupV1 => {
  const hosts = addresses.map(hostOf).filter((value): value is string => value !== undefined);
  if (hosts.some((value) => under(value, "slack.com"))) return { guide: "slack", host, callback, createAddress: slackAppAddress(callback) };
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
