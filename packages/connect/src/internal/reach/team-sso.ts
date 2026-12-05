/*
 * Single sign on for the team. The owner names an OpenID Connect issuer, this team's client at it, the
 * email domains it allows and the role a new person gets. A device that is not a member yet signs in
 * with the authorization code flow and PKCE: the browser comes back to the device's own loopback address
 * (RFC 8252), and the device sends the code here over its sealed link. The nonce is a hash of that
 * link's key, so a token made for one device cannot join another (Core 1.0, 15.5.2). The token is
 * checked before anything in it is used. One person is one member, named by issuer and subject. A
 * removed person needs a new invitation. Invite codes keep working whatever single sign on does.
 */
import { createHash, randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireText } from "../agents/wire-value.js";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import type { MacLink } from "./mac-link.js";
import { askProvider, discover, verifiedIdToken, type Provider } from "./oidc.js";
import { TeamRefused } from "./team.js";

const refuse = (text: string): never => { throw new TeamRefused(text); };
const locator = credentialLocator("team_sso", "oauth_client", 0);
const signInLifetimeMs = 10 * 60_000;
// ponytail: a stranger who knows the team address can start sign ins; this bounds the memory they hold.
const mostWaiting = 1_000;
const offText = "This team does not use single sign on now. Ask the owner for an invite code.";

interface Settings { readonly issuer: string; readonly client_id: string; readonly allowed_domains_json: string; readonly default_role: "admin" | "member"; readonly open_join: number; readonly enabled: number }
interface Waiting { readonly linkKey: string; readonly salt: string; readonly verifier: string; readonly redirectUri: string; readonly provider: Provider; readonly until: number }

export interface TeamSso {
  read(): Promise<unknown>;
  change(input: WireObject): Promise<unknown>;
  /** One sign in step from a device that is not a member yet, over its own sealed link. */
  signIn(linkKey: string, body: Buffer): Promise<{ readonly status: number; readonly body: string }>;
}

const text = (value: WireValue | undefined, maximum: number, what: string): string => isWireText(value) && value.trim().length >= 1 && value.length <= maximum ? value.trim() : refuse(`Give ${what}.`);
const emailIn = (value: WireValue | undefined): string => { const email = text(value, 320, "an email").toLowerCase(); return /^[^@\s]{1,64}@[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(email) ? email : refuse("That is not an email address."); };
const roleIn = (value: WireValue | undefined): "admin" | "member" => value === undefined || value === "member" ? "member" : value === "admin" ? "admin" : refuse("A role for single sign on is member or admin. The owner changes roles after.");
const sha = (value: string): string => createHash("sha256").update(value).digest("base64url");
const nonceOf = (linkKey: string, salt: string): string => sha(`enclavis team sign in ${linkKey} ${salt}`);
/** RFC 6749, 2.3.1: the client id and secret are form encoded before they are joined. */
const formed = (value: string): string => new URLSearchParams([["", value]]).toString().slice(1);

export const createTeamSso = ({ database, credentials, link }: { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly link: MacLink }): TeamSso => {
  const waiting = new Map<string, Waiting>();
  const settings = (): Settings | undefined => database.prepare("SELECT issuer, client_id, allowed_domains_json, default_role, open_join, enabled FROM team_sso WHERE sso_id = 1").get() as Settings | undefined;

  const change = async (input: WireObject): Promise<unknown> => {
    const at = new Date().toISOString();
    if (input.op === "set") {
      const issuer = text(input.issuer, 2048, "the issuer address");
      let parsed: URL | undefined;
      try { parsed = new URL(issuer); } catch { parsed = undefined; }
      if (parsed?.protocol !== "https:" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || issuer !== parsed.href && `${issuer}/` !== parsed.href) refuse("The issuer is an https address with no query or fragment, exactly as the identity provider names itself.");
      const domains = Array.isArray(input.allowedDomains) && input.allowedDomains.length >= 1 && input.allowedDomains.length <= 100 ? input.allowedDomains.map((entry) => text(entry, 253, "each domain").toLowerCase()) : refuse("Give the email domains this team allows.");
      if (!domains.every((domain) => /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain))) refuse("Each allowed domain is a plain domain, such as example.com.");
      const clientId = text(input.clientId, 512, "the client id");
      if (input.secret !== undefined) await credentials.put(locator, text(input.secret, 4096, "the client secret"));
      else if (settings() === undefined) refuse("Give the client secret too.");
      database.prepare("INSERT INTO team_sso (sso_id, issuer, client_id, secret_locator, allowed_domains_json, default_role, open_join, enabled, set_at) VALUES (1, ?, ?, ?, ?, ?, ?, 1, ?) ON CONFLICT (sso_id) DO UPDATE SET issuer = excluded.issuer, client_id = excluded.client_id, secret_locator = excluded.secret_locator, allowed_domains_json = excluded.allowed_domains_json, default_role = excluded.default_role, open_join = excluded.open_join, enabled = 1, set_at = excluded.set_at")
        .run(issuer, clientId, locator.account, JSON.stringify([...new Set(domains)]), roleIn(input.defaultRole), input.openJoin === true ? 1 : 0, at);
      return { schema: "TeamChangedV1", done: input.openJoin === true ? "Single sign on is on. A person with a verified email on an allowed domain joins when they sign in." : "Single sign on is on. A person joins when they sign in with an email you invited." };
    }
    if (input.op === "off") {
      if (database.prepare("UPDATE team_sso SET enabled = 0, set_at = ? WHERE sso_id = 1 AND enabled = 1").run(at).changes === 0) refuse("Single sign on is already off.");
      waiting.clear();
      return { schema: "TeamChangedV1", done: "Single sign on is off. Every member keeps their place, and invite codes work as before." };
    }
    if (input.op === "invite") {
      const email = emailIn(input.email);
      database.prepare("INSERT INTO team_sso_invites (email, role, invited_at) VALUES (?, ?, ?) ON CONFLICT (email) DO UPDATE SET role = excluded.role, invited_at = excluded.invited_at").run(email, roleIn(input.role), at);
      return { schema: "TeamChangedV1", done: `${email} can join when they sign in.` };
    }
    if (input.op === "uninvite") {
      if (database.prepare("DELETE FROM team_sso_invites WHERE email = ?").run(emailIn(input.email)).changes === 0) refuse("That email is not invited.");
      return { schema: "TeamChangedV1", done: "The invitation was taken back." };
    }
    return refuse("Single sign on changes are set, off, invite and uninvite.");
  };

  const start = async (linkKey: string, asked: Record<string, unknown>): Promise<unknown> => {
    const row = settings();
    if (row?.enabled !== 1) refuse(offText);
    const redirectUri = typeof asked.redirectUri === "string" && /^http:\/\/127\.0\.0\.1:\d{1,5}\/callback$/.test(asked.redirectUri) ? asked.redirectUri : refuse("The device's return address must be on its own loopback.");
    const provider = await discover(row!.issuer);
    const now = Date.now();
    for (const [state, entry] of waiting) if (entry.until < now) waiting.delete(state);
    if (waiting.size >= mostWaiting) refuse("Too many sign ins are waiting. Try again in a few minutes.");
    const state = randomBytes(32).toString("base64url");
    const entry: Waiting = { linkKey, salt: randomBytes(32).toString("base64url"), verifier: randomBytes(32).toString("base64url"), redirectUri, provider, until: now + signInLifetimeMs };
    waiting.set(state, entry);
    const address = new URL(provider.authorize);
    for (const [name, value] of Object.entries({ response_type: "code", client_id: row!.client_id, redirect_uri: redirectUri, scope: "openid email profile", state, nonce: nonceOf(linkKey, entry.salt), code_challenge: sha(entry.verifier), code_challenge_method: "S256" })) address.searchParams.set(name, value);
    return { schema: "TeamSsoStartV1", signIn: address.href, state };
  };

  const finish = async (linkKey: string, asked: Record<string, unknown>): Promise<unknown> => {
    const state = typeof asked.state === "string" ? asked.state : "";
    const entry = waiting.get(state);
    waiting.delete(state);
    if (entry === undefined || entry.until < Date.now()) refuse("This sign in is not waiting any more, or its answer did not match. Start again.");
    if (entry!.linkKey !== linkKey) refuse("This sign in was started on another device.");
    const row = settings();
    if (row?.enabled !== 1) refuse(offText);
    const code = typeof asked.code === "string" && asked.code.length >= 1 && asked.code.length <= 4096 ? asked.code : refuse("The identity provider sent no sign in code.");
    const secret = await credentials.read(locator) ?? refuse("The team's client secret is missing. The owner sets single sign on again.");
    const tokens = await askProvider(entry!.provider.token, "token", { grant_type: "authorization_code", code, redirect_uri: entry!.redirectUri, code_verifier: entry!.verifier }, { authorization: `Basic ${Buffer.from(`${formed(row!.client_id)}:${formed(secret)}`).toString("base64")}` });
    const claims = await verifiedIdToken(entry!.provider, row!.client_id, tokens.id_token, nonceOf(linkKey, entry!.salt));
    const subject = claims.sub as string;
    let email = claims.email;
    let verified = claims.email_verified;
    // The ID token's own claims come first. Account details count only when they name the same person (Core 1.0, 5.3.2).
    if ((typeof email !== "string" || typeof verified !== "boolean") && entry!.provider.userinfo !== undefined && typeof tokens.access_token === "string") {
      const info = await askProvider(entry!.provider.userinfo, "account details", undefined, { authorization: `Bearer ${tokens.access_token}` });
      if (info.sub !== subject) refuse("The identity provider's account details are for a different person. Nothing was kept.");
      if (typeof email !== "string") email = info.email;
      if (typeof verified !== "boolean" && info.email === email) verified = info.email_verified;
    }
    if (typeof email !== "string" || !/^[^@\s]{1,64}@[^@\s]{1,255}$/.test(email)) return refuse("The identity provider gave no email for you.");
    if (verified !== true) refuse("Your email is not verified with the identity provider.");
    const lower = email.toLowerCase();
    if (!(JSON.parse(row!.allowed_domains_json) as string[]).includes(lower.slice(lower.lastIndexOf("@") + 1))) refuse("Your email's domain is not one this team allows.");

    const known = database.prepare("SELECT device_id FROM team_sso_identities WHERE issuer = ? AND subject = ?").get(row!.issuer, subject) as { device_id: string } | undefined;
    const member = known !== undefined && database.prepare("SELECT 1 FROM paired_devices WHERE device_id = ? AND removed_at IS NULL").get(known.device_id) !== undefined;
    const invite = database.prepare("SELECT role FROM team_sso_invites WHERE email = ?").get(lower) as { role: "admin" | "member" } | undefined;
    const name = typeof asked.name === "string" && asked.name.trim().length > 0 ? asked.name.trim().slice(0, 80) : typeof claims.name === "string" && claims.name.trim().length > 0 ? claims.name.trim().slice(0, 80) : lower.slice(0, 80);
    const at = new Date().toISOString();
    // A member signing in again moves to this device's key, keeping their role; the old key ends at once.
    if (member) return { schema: "TeamSsoJoinedV1", deviceId: link.admit(linkKey, name, undefined, known!.device_id), again: true };
    if (known !== undefined && invite === undefined) refuse("You were removed from this team. Ask the owner to invite you again.");
    const role = invite?.role ?? (row!.open_join === 1 ? row!.default_role : refuse(`This team needs an invitation for ${lower}. Ask the owner.`));
    const deviceId = link.admit(linkKey, name, role);
    database.prepare("DELETE FROM team_sso_invites WHERE email = ?").run(lower);
    database.prepare("INSERT INTO team_sso_identities (issuer, subject, device_id, email, linked_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT (issuer, subject) DO UPDATE SET device_id = excluded.device_id, email = excluded.email, linked_at = excluded.linked_at").run(row!.issuer, subject, deviceId, lower, at);
    return { schema: "TeamSsoJoinedV1", deviceId, role };
  };

  return {
    read: async () => {
      const row = settings();
      return {
        schema: "TeamSsoV1",
        on: row?.enabled === 1,
        ...row === undefined ? {} : { issuer: row.issuer, clientId: row.client_id, secretKept: await credentials.present(locator), allowedDomains: JSON.parse(row.allowed_domains_json) as string[], defaultRole: row.default_role, openJoin: row.open_join === 1 },
        invites: database.prepare("SELECT email, role, invited_at AS invitedAt FROM team_sso_invites ORDER BY invited_at").all(),
        teamAddress: await link.address(),
      };
    },
    change,
    signIn: async (linkKey, body) => {
      let asked: Record<string, unknown> = {};
      try { const parsed: unknown = JSON.parse(body.toString("utf8")); if (typeof parsed === "object" && parsed !== null) asked = parsed as Record<string, unknown>; } catch { /* refused below */ }
      try {
        if (asked.step === "start") return { status: 200, body: JSON.stringify(await start(linkKey, asked)) };
        if (asked.step === "finish") return { status: 200, body: JSON.stringify(await finish(linkKey, asked)) };
        return refuse("That is not a sign in step.");
      } catch (error) {
        if (error instanceof TeamRefused) return { status: 403, body: JSON.stringify({ error: { message: error.message, code: "sign_in_refused" } }) };
        throw error;
      }
    },
  };
};
