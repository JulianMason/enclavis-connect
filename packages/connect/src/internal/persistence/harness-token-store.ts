import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { HarnessTokenV1, ModelDelegationV1 } from "../../contracts/built-tool-types.js";
import { trustAmount } from "../trust/trust-settings.js";
import { findLiveAttachment } from "./attachment-store.js";
import { readUntilAuthorityWrite } from "./authority-reads.js";

/*
 * Named tokens a person makes for one harness. The token is shown once and
 * only its SHA-256 is kept. It acts as that harness and nothing more: same
 * Toolkit, same Trust settings, tools only. It ends when revoked, when its
 * time runs out, or when the harness is detached.
 */
export const TOKEN_PREFIX = "ect_";
type TokenRow = { token_id: string; agent_id: string; name: string; created_at: string; expires_at: string | null; last_used_at: string | null };

const digest = (token: string): string => createHash("sha256").update(token).digest("hex");
const live = "revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)";

export const harnessTokens = (database: DatabaseSync, agentId: string): HarnessTokenV1[] =>
  (database.prepare(`SELECT token_id, agent_id, name, created_at, expires_at, last_used_at FROM harness_tokens WHERE agent_id = ? AND ${live} ORDER BY created_at DESC`).all(agentId, new Date().toISOString()) as TokenRow[])
    .map((row) => ({ tokenId: row.token_id, name: row.name, createdAt: row.created_at, expiresAt: row.expires_at, lastUsedAt: row.last_used_at }));

/** Makes a token for an attached harness, its lifetime capped by that harness's Trust setting. No lifetime means until revoked, and only when Trust sets no cap. */
export const makeHarnessToken = (database: DatabaseSync, agentId: string, name: string, lifetimeMs: number | null, replacing?: string): { readonly token: string; readonly made: HarnessTokenV1 } | { readonly refused: string } => {
  const named = name.trim();
  if (named.length < 1 || named.length > 80) return { refused: "Give the token a name of 1 to 80 characters." };
  if (findLiveAttachment(database, agentId) === undefined) return { refused: "Attach this harness before you make a token for it." };
  const cap = trustAmount(database, "token_lifetime", { agentId });
  if (lifetimeMs !== null && (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 60_000)) return { refused: "A token lasts at least one minute." };
  if (lifetimeMs === null && cap !== undefined) return { refused: "Permissions cap how long this harness's tokens last. Pick a lifetime." };
  if (lifetimeMs !== null && cap !== undefined && lifetimeMs > cap) return { refused: "Permissions cap how long this harness's tokens last. Pick a shorter lifetime." };
  if ((database.prepare(`SELECT COUNT(*) AS count FROM harness_tokens WHERE agent_id = ? AND token_id IS NOT ? AND ${live}`).get(agentId, replacing ?? null, new Date().toISOString()) as { count: number }).count >= 20) return { refused: "This harness has 20 tokens. Revoke one first." };
  const token = `${TOKEN_PREFIX}${randomBytes(32).toString("base64url")}`;
  const now = Date.now();
  const made: HarnessTokenV1 = { tokenId: randomUUID(), name: named, createdAt: new Date(now).toISOString(), expiresAt: lifetimeMs === null ? null : new Date(now + lifetimeMs).toISOString(), lastUsedAt: null };
  database.prepare("INSERT INTO harness_tokens (token_id, agent_id, name, token_sha256, created_at, expires_at, last_used_at, revoked_at) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL)").run(made.tokenId, agentId, made.name, digest(token), made.createdAt, made.expiresAt);
  return { token, made };
};

export const revokeHarnessToken = (database: DatabaseSync, agentId: string, tokenId: string): boolean =>
  database.prepare("UPDATE harness_tokens SET revoked_at = ? WHERE token_id = ? AND agent_id = ? AND revoked_at IS NULL").run(new Date().toISOString(), tokenId, agentId).changes === 1;

/**
 * A new token in place of a live one, with its name and lifetime. The old one ends now, or after
 * the overlap the owner picks, at most an hour, so a program can move to the new one first.
 */
export const rotateHarnessToken = (database: DatabaseSync, agentId: string, tokenId: string, overlapMs: number): { readonly token: string; readonly made: HarnessTokenV1; readonly oldEndsAt: string } | { readonly refused: string } => {
  if (!Number.isSafeInteger(overlapMs) || overlapMs < 0 || overlapMs > 3_600_000) return { refused: "Keep the old token for at most one hour." };
  const now = Date.now();
  const old = database.prepare(`SELECT name, created_at, expires_at FROM harness_tokens WHERE token_id = ? AND agent_id = ? AND ${live}`).get(tokenId, agentId, new Date(now).toISOString()) as { name: string; created_at: string; expires_at: string | null } | undefined;
  if (old === undefined) return { refused: "That token has ended, or is not this harness's. Make a new one." };
  const ends = new Date(old.expires_at === null ? now + overlapMs : Math.min(now + overlapMs, Date.parse(old.expires_at))).toISOString();
  database.exec("BEGIN IMMEDIATE");
  try {
    const made = makeHarnessToken(database, agentId, old.name, old.expires_at === null ? null : Date.parse(old.expires_at) - Date.parse(old.created_at), tokenId);
    if ("refused" in made) { database.exec("ROLLBACK"); return made; }
    database.prepare(overlapMs === 0 ? "UPDATE harness_tokens SET revoked_at = ? WHERE token_id = ?" : "UPDATE harness_tokens SET expires_at = ? WHERE token_id = ?").run(ends, tokenId);
    database.exec("COMMIT");
    return { ...made, oldEndsAt: ends };
  } catch (error) { database.exec("ROLLBACK"); throw error; }
};

/** The harness a presented token stands for while it is live, and its id. */
export const resolveHarnessToken = (database: DatabaseSync, token: string | undefined): { readonly tokenId: string; readonly agentId: string; readonly expiresAt: string | null } | undefined => {
  if (token === undefined || !token.startsWith(TOKEN_PREFIX)) return undefined;
  const row = database.prepare(`SELECT token_id, agent_id, expires_at FROM harness_tokens WHERE token_sha256 = ? AND ${live}`).get(digest(token), new Date().toISOString()) as { token_id: string; agent_id: string; expires_at: string | null } | undefined;
  if (row === undefined || findLiveAttachment(database, row.agent_id) === undefined) return undefined;
  return { tokenId: row.token_id, agentId: row.agent_id, expiresAt: row.expires_at };
};

/** Whether a presented token still stands for this token id. Its end time is checked on every ask. */
export const harnessTokenStaysCurrent = (database: DatabaseSync, token: string | undefined, tokenId: string): (() => boolean) => {
  const resolved = readUntilAuthorityWrite(database, () => resolveHarnessToken(database, token));
  return () => { const current = resolved(); return current?.tokenId === tokenId && (current.expiresAt === null || current.expiresAt > new Date().toISOString()); };
};

/** Notes a use, at most once a minute. */
export const touchHarnessToken = (database: DatabaseSync, tokenId: string): void => {
  const now = Date.now();
  database.prepare("UPDATE harness_tokens SET last_used_at = ? WHERE token_id = ? AND (last_used_at IS NULL OR last_used_at < ?)").run(new Date(now).toISOString(), tokenId, new Date(now - 60_000).toISOString());
};

/*
 * Model delegations: a credential the owner issues, for a while or until revoked, so another Connect can call this
 * Connect's model endpoint, and nothing else. They are harness_tokens rows under one agent id no
 * harness has, so a detach never touches them and a harness token lookup never finds them. The
 * owner's sign in stays here; the holder only ever sees this credential.
 */
export const DELEGATION_PREFIX = "ecd_";
export const DELEGATION_AGENT = "delegation";
type DelegationRow = { token_id: string; name: string; created_at: string; expires_at: string | null; last_used_at: string | null; models_json: string | null };
const callsOf = (database: DatabaseSync, tokenId: string): number => (database.prepare("SELECT COUNT(*) AS count FROM invocations WHERE attachment_id = ?").get(`grant:${DELEGATION_AGENT}:${tokenId}`) as { count: number }).count;

export const modelDelegations = (database: DatabaseSync): ModelDelegationV1[] =>
  (database.prepare(`SELECT token_id, name, created_at, expires_at, last_used_at, models_json FROM harness_tokens WHERE agent_id = ? AND ${live} ORDER BY created_at DESC`).all(DELEGATION_AGENT, new Date().toISOString()) as DelegationRow[])
    .map((row) => ({ tokenId: row.token_id, label: row.name, models: row.models_json === null ? null : JSON.parse(row.models_json) as string[], createdAt: row.created_at, expiresAt: row.expires_at, lastUsedAt: row.last_used_at, calls: callsOf(database, row.token_id) }));

/** Why Connect would not issue this delegation now, or undefined when it would. A program's ask is checked with it before the window shows it. A null lifetime lasts until the owner revokes it. */
export const delegationRefused = (database: DatabaseSync, label: string, lifetimeMs: number | null = 3_600_000, models?: readonly string[]): string | undefined => {
  const named = label.trim();
  if (named.length < 1 || named.length > 80) return "Give the delegation a label of 1 to 80 characters.";
  if (lifetimeMs !== null && (!Number.isSafeInteger(lifetimeMs) || lifetimeMs < 60_000)) return "A delegation lasts at least one minute.";
  const cap = trustAmount(database, "token_lifetime");
  if (lifetimeMs === null && cap !== undefined) return "Permissions cap how long tokens last. Pick a lifetime.";
  if (lifetimeMs !== null && cap !== undefined && lifetimeMs > cap) return "Permissions cap how long tokens last. Pick a shorter lifetime.";
  if (models !== undefined && (models.length < 1 || models.some((model) => model.trim().length < 1 || model.length > 256))) return "Name each model the delegation may use, or leave models out for any.";
  if (modelDelegations(database).some((given) => given.label === named)) return "A live delegation already has this label. Pick another or revoke that one.";
  return undefined;
};

/** Issues a delegation, an hour unless the owner picks a length or null for until revoked. A Trust token lifetime cap applies here too. */
export const makeModelDelegation = (database: DatabaseSync, label: string, lifetimeMs: number | null = 3_600_000, models?: readonly string[]): { readonly token: string; readonly made: ModelDelegationV1 } | { readonly refused: string } => {
  const refused = delegationRefused(database, label, lifetimeMs, models);
  if (refused !== undefined) return { refused };
  const named = label.trim();
  const token = `${DELEGATION_PREFIX}${randomBytes(32).toString("base64url")}`;
  const now = Date.now();
  const made: ModelDelegationV1 = { tokenId: randomUUID(), label: named, models: models === undefined ? null : [...new Set(models)], createdAt: new Date(now).toISOString(), expiresAt: lifetimeMs === null ? null : new Date(now + lifetimeMs).toISOString(), lastUsedAt: null, calls: 0 };
  database.prepare("INSERT INTO harness_tokens (token_id, agent_id, name, token_sha256, created_at, expires_at, last_used_at, revoked_at, models_json) VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)").run(made.tokenId, DELEGATION_AGENT, made.label, digest(token), made.createdAt, made.expiresAt, made.models === null ? null : JSON.stringify(made.models));
  return { token, made };
};

/** Ends a delegation now, found by its id or its label. */
export const revokeModelDelegation = (database: DatabaseSync, idOrLabel: string): boolean =>
  database.prepare(`UPDATE harness_tokens SET revoked_at = ? WHERE agent_id = ? AND (token_id = ? OR name = ?) AND ${live}`).run(new Date().toISOString(), DELEGATION_AGENT, idOrLabel, idOrLabel, new Date().toISOString()).changes > 0;

/** The delegation a presented credential stands for while it is live. Read on every request, so a revoke or the end time holds at once. */
export const resolveModelDelegation = (database: DatabaseSync, token: string | undefined): { readonly tokenId: string; readonly expiresAt: string | null; readonly models: readonly string[] | null } | undefined => {
  if (token === undefined || !token.startsWith(DELEGATION_PREFIX)) return undefined;
  const row = database.prepare(`SELECT token_id, expires_at, models_json FROM harness_tokens WHERE token_sha256 = ? AND agent_id = ? AND ${live}`).get(digest(token), DELEGATION_AGENT, new Date().toISOString()) as { token_id: string; expires_at: string | null; models_json: string | null } | undefined;
  return row === undefined ? undefined : { tokenId: row.token_id, expiresAt: row.expires_at, models: row.models_json === null ? null : JSON.parse(row.models_json) as string[] };
};

/** The label of a delegation by id, live or ended, so the ledger and usage name it. */
export const delegationLabel = (database: DatabaseSync, tokenId: string): string | undefined =>
  (database.prepare("SELECT name FROM harness_tokens WHERE token_id = ? AND agent_id = ?").get(tokenId, DELEGATION_AGENT) as { name: string } | undefined)?.name;
