import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_CONNECTIONS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { Connections } from "./index.js";
import type {
  ConnectionCommandV1,
  ConnectionCredentialInputV1,
  ConnectionPlanV1,
  ConnectionQueryV1,
  ConnectionResultV1,
  ConnectionSnapshotV1,
  OwnerConfirmationV1,
  RedactedConnectionCommandV1,
  ResultRejectReasonV1,
} from "../contracts/types.js";
import { credentialLocator, type CredentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel, normalizeOAuthAudience, oauthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { readConnectionSecret } from "../internal/credentials/connection-secret.js";
import {
  clearModelConnectionCredential,
  deleteStagedModelConnection,
  findModelConnectionByEndpoint,
  findModelConnectionByPlan,
  listStagedModelConnections,
  listUnpurgedModelConnections,
  modelSummary,
} from "../internal/persistence/model-connection-store.js";
import {
  clearToolConnectionCredential,
  deleteStagedToolConnection,
  findToolConnectionByPlan,
  listStagedToolConnections,
  listUnpurgedToolConnections,
  toolSourceSummary,
} from "../internal/persistence/tool-connection-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { createHttpUpstreamProbe, type UpstreamProbe } from "../internal/upstream/model-probe.js";
import { createHttpToolSourceProbe, type ToolSourceProbe } from "../internal/upstream/mcp-client.js";
import { createMcpProtocolAdapter, createProtocolRegistry, type ProtocolRegistry } from "../internal/protocols/registry.js";
import { createOpenApiProtocolAdapter } from "../internal/protocols/openapi.js";
import { createGraphqlProtocolAdapter } from "../internal/protocols/graphql.js";
import { createGoogleDiscoveryProtocolAdapter } from "../internal/protocols/google-discovery.js";
import { createCustomManifestProtocolAdapter } from "../internal/protocols/custom-manifest.js";
import { createGovernedWebsiteProtocolAdapter } from "../internal/protocols/website.js";
import { startToolSourceMaintenance } from "./tool-source-maintenance.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import {
  authorityDigest,
  authorityRevision,
  connectionWrite,
  disconnectWrite,
  readAuthorityState,
  type AuthorityState,
  type ConnectionDraft,
  type DisconnectDraft,
} from "./connection-writes.js";
import { recoverOAuthPlan } from "./oauth-plan-recovery.js";
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
/**
 * The credential material a row is entitled to remove.
 *
 * A locator is derived from the row's own identity, so a row naming anything
 * else is not one this build wrote. Connect will not remove that material and
 * will not record its removal as done either: deleting it could take a key a
 * live connection still needs, and clearing the pointer would throw away the
 * one marker that says the work is unfinished.
 */
const purgeTarget = (row: { readonly connectionId: string; readonly generation: number; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }): { readonly locator: CredentialLocator | undefined; readonly ours: boolean } => {
  if (row.credentialLocator === undefined) return { locator: undefined, ours: true };
  const apiKey = credentialLocator(row.connectionId, "api_key", row.generation);
  const oauthGrant = credentialLocator(row.connectionId, "oauth_grant", row.generation);
  if (row.credentialLocator === apiKey.account) return { locator: apiKey, ours: true };
  if (isOAuthAccountLabel(row.accountLabel) && row.credentialLocator === oauthGrant.account) return { locator: oauthGrant, ours: true };
  return { locator: undefined, ours: false };
};
const planTimeToLiveMs = 5 * 60 * 1000;
const oauthPlanTimeToLiveMs = 10 * 60 * 1000;
const confirmationSkewMs = 60 * 1000;
const sweepIntervalMs = 30 * 1000;
const maximumEndpointLength = 2048;
const maximumProviderLength = 64;
const maximumLabelLength = 128;
/**
 * Elapsed time that no clock change can move.
 *
 * A plan's five minutes must be five real minutes. Wall-clock time is kept for
 * what the owner is shown, because that is the only place a human-readable
 * instant means anything.
 */
const elapsedMs = (): number => Number(process.hrtime.bigint() / 1_000_000n);

/**
 * A prepared change that has not been confirmed yet.
 *
 * The pending credential lives in daemon memory, not on disk. An API key paste
 * is one short interaction bounded by the plan's own five-minute life, so there
 * is nothing a restart could usefully resume. Writing it to the credential store
 * first would only create material that outlives the plan when the daemon dies
 * between prepare and apply. A sweep drops the plan, and the key with it, as
 * soon as that life ends, whether or not anyone calls again.
 */
interface PendingPlan {
  readonly planId: string;
  readonly planDigest: string;
  readonly deadlineMs: number;
  readonly issuedAtMs: number;
  readonly expiresAtMs: number;
  readonly command: RedactedConnectionCommandV1;
  readonly expectedSourceDigest: string;
  /**
   * The authority revision the plan was made against.
   *
   * The digest describes the live rows, and those can return to what they were:
   * connect something and end it again and the digest is what it was before,
   * while the revision has moved on twice. Holding the revision as well means a
   * plan is applied to the state it was shown, not merely to one that looks
   * like it.
   */
  readonly expectedRevision: number;
  readonly change: PlannedChange;
}
/**
 * The two shapes of change a plan can hold.
 *
 * Adding a connection creates material and must verify it. Ending one removes
 * material and verifies nothing. They share the plan, the owner's confirmation
 * and the digest binding, and nothing else, so what each one carries is stated
 * apart rather than as optional fields on one record.
 */
type PlannedChange =
  | { readonly kind: "add"; readonly draft: ConnectionDraft; readonly credentialKind: "api_key" | "none"; readonly secret: string | undefined; readonly oauth?: Extract<ConnectionCredentialInputV1, { readonly kind: "oauth" }> }
  | { readonly kind: "disconnect"; readonly draft: DisconnectDraft };

export interface LocalConnectionsOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  /** Private durable OAuth recovery; adapters never receive this owner. */
  readonly oauth?: OAuthOperations;
  /** Dedicated loopback callback address, never the authenticated Desktop UI origin. */
  readonly oauthRedirectUri?: string;
  readonly probe?: UpstreamProbe;
  readonly toolProbe?: ToolSourceProbe;
  /** Internal protocol adapters; Connections remains the only lifecycle owner. */
  readonly protocolRegistry?: ProtocolRegistry;
  /** Throws when the open database is no longer the file at the configured path. */
  readonly verifyDatabaseIdentity?: () => void;
  /** Private cadence for full source revalidation; production uses five minutes. */
  readonly sourceRefreshMs?: number;
  /** Immutable local owner for MCP App resources discovered from a source. */
  readonly artifacts?: ArtifactStore;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

/** The commands this milestone answers. Every other one is a later artifact. */
type PlannedCommandV1 = Extract<ConnectionCommandV1, { readonly kind: "add_model" | "add_tool_source" | "disconnect" }>;

const rejectedPlan = (planId: string, reason: "unsupported_in_c0" | "invalid_command" | "conflict"): ConnectionPlanV1 => ({ schema: "ConnectionPlanV1", planId, status: "rejected", reason });
const rejectedResult = (planId: string, reason: ResultRejectReasonV1): ConnectionResultV1 => ({ schema: "ConnectionResultV1", planId, status: "rejected", reason });

/**
 * What Connect will store, derived from what the owner typed.
 *
 * Only the origin and path survive. A query string or fragment is refused
 * rather than trimmed, because a provider key pasted into the URL would
 * otherwise land in the plan, in the change summary and in SQLite, where the
 * credential store is the only place credential material may live.
 */
const normalizedAddress = (endpoint: string): string | undefined => {
  if (endpoint.length === 0 || endpoint.length > maximumEndpointLength) return undefined;
  let parsed: URL;
  try { parsed = new URL(endpoint); } catch { return undefined; }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return undefined;
  // Plain HTTP is accepted only for a loopback endpoint, where the credential
  // never leaves the machine. Anything else must be encrypted in transit.
  const loopback = parsed.hostname === "127.0.0.1" || parsed.hostname === "localhost" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
  if (parsed.protocol === "http:" && !loopback) return undefined;
  if (parsed.username !== "" || parsed.password !== "") return undefined;
  if (parsed.search !== "" || parsed.hash !== "") return undefined;
  const normalized = `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  return normalized.length === 0 || normalized.length > maximumEndpointLength ? undefined : normalized;
};

const decoded = (value: string): string => { try { return decodeURIComponent(value); } catch { return value; } };

/**
 * Whether the owner typed their key into a field that is not the key field.
 *
 * A key pasted into the name, the provider or the path of an endpoint would be
 * written to SQLite and shown back on screen. The credential store is the only
 * place that material may live, so the whole change is refused rather than
 * quietly cleaned up.
 */
const carriesSecret = (secret: string | undefined, fields: readonly string[]): boolean =>
  secret !== undefined && secret.length > 0 && fields.some((field) => field.includes(secret) || decoded(field).includes(secret));

const hostOf = (address: string): string | undefined => { try { return new URL(address).host; } catch { return undefined; } };

const defaultModelLabel = (provider: string, endpoint: string): string => {
  const host = hostOf(endpoint);
  return (host === undefined ? provider : `${provider} at ${host}`).slice(0, maximumLabelLength);
};

const defaultSourceLabel = (source: string): string => (hostOf(source) ?? "tool source").slice(0, maximumLabelLength);

const snapshotOf = (state: AuthorityState): ConnectionSnapshotV1 => state.models.length === 0 && state.toolSources.length === 0 ? EMPTY_CONNECTIONS : (() => {
  const common = { schema: "ConnectionSnapshotV1" as const, authorityId: "local" as const, models: state.models.map(modelSummary), toolSources: state.toolSources.map(toolSourceSummary), generation: authorityRevision(state) };
  return state.toolSources.some((source) => source.lifecycleState === "verification_required") ? { ...common, status: "degraded" as const, degradation: "source_unavailable" as const } : { ...common, status: "ready" as const };
})();

export const createLocalConnections = ({
  database,
  credentials,
  oauth,
  oauthRedirectUri,
  probe = createHttpUpstreamProbe(),
  toolProbe = createHttpToolSourceProbe(),
  protocolRegistry = createProtocolRegistry({ mcp: createMcpProtocolAdapter(toolProbe), openapi: createOpenApiProtocolAdapter(), graphql: createGraphqlProtocolAdapter(), discovery: createGoogleDiscoveryProtocolAdapter(), custom: createCustomManifestProtocolAdapter(), website: createGovernedWebsiteProtocolAdapter() }),
  verifyDatabaseIdentity = () => undefined,
  sourceRefreshMs,
  artifacts,
  now = () => new Date(),
  newId = randomUUID,
}: LocalConnectionsOptions): Connections => {
  const pending = new Map<string, PendingPlan>();
  if (sourceRefreshMs !== undefined) startToolSourceMaintenance({ database, credentials, protocols: protocolRegistry, artifacts, now }, sourceRefreshMs);
  // A refusal has no durable effect, so it is remembered only for this run. A
  // repeat after a restart is told the plan is unknown, which is the truth.
  const refused = new Map<string, ConnectionResultV1>();

  const currentState = (): AuthorityState => readAuthorityState(database);

  /**
   * A plan dies on whichever clock reaches its end first.
   *
   * The monotonic deadline is the one an owner cannot move: rolling the wall
   * clock back cannot revive a plan, and the key it holds still leaves memory on
   * time. The wall clock is kept beside it so a machine that slept, or one whose
   * time jumped forward, expires a plan early rather than late.
   */
  const expired = (plan: PendingPlan, atMs: number, wallMs: number): boolean =>
    plan.deadlineMs <= atMs || plan.expiresAtMs <= wallMs;

  const dropExpired = (atMs: number, wallMs: number): void => {
    for (const [planId, plan] of pending) if (expired(plan, atMs, wallMs)) pending.delete(planId);
  };
  // Nothing calling in is what expires a plan. The key a plan holds must leave
  // memory on time even if the owner walks away, so the sweep is its own clock.
  const sweep = setInterval(() => dropExpired(elapsedMs(), now().getTime()), sweepIntervalMs);
  sweep.unref();

  /**
   * One writer at a time.
   *
   * Reading the current state, writing the credential and committing the row
   * must be one operation. Two applies that interleave would each check a state
   * the other then changed, and both would report success.
   */
  let writes: Promise<unknown> = Promise.resolve();
  const serialize = <T>(work: () => Promise<T>): Promise<T> => {
    const run = writes.then(work, work);
    writes = run.then(() => undefined, () => undefined);
    return run;
  };

  const stagedRows = (): readonly { readonly row: { readonly connectionId: string; readonly generation: number; readonly credentialKind: "api_key" | "none"; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }; readonly drop: () => void }[] => [
    ...listStagedModelConnections(database).map((row) => ({ row, drop: () => deleteStagedModelConnection(database, row.connectionId) })),
    ...listStagedToolConnections(database).map((row) => ({ row, drop: () => deleteStagedToolConnection(database, row.connectionId) })),
  ];

  /**
   * Clears the unfinished writes of a previous run.
   *
   * A staging row means the daemon died between naming a credential and
   * confirming it. The material may or may not exist; removing it is safe either
   * way, because nothing has ever read it. The owner simply connects again.
   *
   * A locator is removed only when it is the one this row's own identity
   * derives. A row that names some other row's material is cleared without
   * touching the credential store, so a tampered row cannot delete a key that a
   * live connection still needs.
   */
  const clearStagedWrites = async (): Promise<void> => {
    for (const { row, drop } of stagedRows()) {
      // A browser authorization is intentionally a staging connection until
      // the provider callback finishes. It is not torn down by ordinary crash
      // debris recovery while its durable OAuth operation is still pending.
      if (isOAuthAccountLabel(row.accountLabel) && oauth !== undefined) {
        const state = await oauth.statusForConnection(row.connectionId);
        if (state.status === "authorization_pending" || state.status === "succeeded") continue;
      }
      // Read again, immediately before acting on what was read. A file swapped
      // at the configured path while this pass runs would otherwise name a key
      // this daemon then removes, and the row it names is not this daemon's.
      //
      // This narrows the window; it does not close it. The removal is a call to
      // a store outside this database, so a swap during that call is still
      // possible. What this refuses is the larger case: a daemon carrying rows
      // read from a database that is no longer the one at its own path.
      verifyDatabaseIdentity();
      // A row this pass cannot clear is left for the next attempt rather than
      // failing the daemon. Nothing reads a staging row, so keeping it costs the
      // owner nothing.
      try {
        const target = purgeTarget(row);
        if (target.locator !== undefined) await credentials.remove(target.locator);
        drop();
      } catch { /* retried at the next attempt */ }
    }
  };

  /**
   * The disconnects whose credential is not gone yet.
   *
   * A row that has been ended but still names material is the durable trace of
   * a purge that did not finish. The locator is the trace itself, so clearing it
   * is what makes the row stop asking to be finished.
   */
  const unpurgedRows = (): readonly { readonly row: { readonly connectionId: string; readonly generation: number; readonly credentialLocator: string | undefined; readonly accountLabel: string | undefined }; readonly purged: (at: string) => void }[] => [
    ...listUnpurgedModelConnections(database).map((row) => ({ row, purged: (at: string) => clearModelConnectionCredential(database, row.connectionId, at) })),
    ...listUnpurgedToolConnections(database).map((row) => ({ row, purged: (at: string) => clearToolConnectionCredential(database, row.connectionId, at) })),
  ];

  /** Finishes what a disconnect started. */
  const purgeDisconnected = async (): Promise<void> => {
    for (const { row, purged } of unpurgedRows()) {
      // Checked here as well as at the top of the pass, for the same reason: a
      // removal acts on the world outside this database, and it must act only
      // on what this daemon's own database named.
      verifyDatabaseIdentity();
      // A row this pass cannot finish keeps its locator, so the next call tries
      // again. Nothing can use the connection in the meantime.
      const target = purgeTarget(row);
      if (!target.ours) continue;
      try {
        if (target.locator !== undefined) await credentials.remove(target.locator);
        purged(now().toISOString());
      } catch { /* retried at the next call */ }
    }
  };

  /**
   * Ends the connections whose credential material is gone.
   *
   * An older copy of the database names material the owner has since removed.
   * Restored, its rows would come back as connections: listed, offered in the
   * catalogue and selectable, with the revision they carried before the ending.
   * So every live row that names material is asked for once at start, and one
   * whose material is absent is ended exactly as a disconnect ends it.
   *
   * Absent is not unavailable. A credential store that cannot answer leaves the
   * row alone, because carrying a connection nobody can use until the next
   * start is better than ending one the owner still has.
   *
   * Absent is also stable here. The material is a generic password this machine
   * wrote and nothing synchronises, so the ways it can be missing are the ways
   * that mean the connection is over: a purge that finished, a database from
   * before one, or the owner removing the key themselves.
   */
  const endConnectionsWithoutMaterial = async (): Promise<void> => {
    const state = currentState();
    const drafts: readonly DisconnectDraft[] = [
      ...state.models.map((row) => ({ kind: "model", row }) as const),
      ...state.toolSources.map((row) => ({ kind: "tool_source", row }) as const),
    ];
    for (const draft of drafts) {
      // A row naming material this build did not write is left as it is. Its
      // credential is not the one its identity derives, so what the store says
      // about that material says nothing about this row.
      const target = purgeTarget(draft.row);
      if (target.locator === undefined) continue;
      let stored: boolean;
      try {
        stored = await credentials.present(target.locator);
      } catch {
        // Only this is turned into "leave the row alone", because only this is
        // the store failing to answer. A database that is not the file at the
        // configured path, or a write that fails, is a failure of the pass and
        // is raised: swallowed, it would read as a keychain that said nothing.
        continue;
      }
      if (stored) continue;
      verifyDatabaseIdentity();
      const stamp = now().toISOString();
      // The ending is written under a plan of its own. Nothing here is a change
      // the owner asked for, so nothing here may answer as one: keeping the
      // row's original plan would let a repeat of that plan's confirmation be
      // told it applied, and told so with a revision it never carried.
      const write = disconnectWrite(draft, { database, planId: `recovered-${newId()}`, planDigest: digest(JSON.stringify({ recovered: draft.row.connectionId, generation: draft.row.generation })), revision: nextAuthorityRevision(database) });
      write.end(stamp);
      write.purged(stamp);
    }
  };

  /**
   * Recovery that keeps trying.
   *
   * Debris holds the unique index on its upstream, so a credential store that
   * was locked at start must not leave the owner unable to connect that upstream
   * for the life of the daemon. The presence of a staging row is the trigger,
   * not a once-per-run latch, so debris from a failure during this run is
   * cleared at the next call in the same way as debris from the last run.
   */
  // Whether the database this run opened has been reconciled with the
  // credential store. Once is enough: a file swapped under a running daemon is
  // refused by the identity check rather than read.
  let reconciled = false;
  const ensureRecovered = async (): Promise<void> => {
    // Before the first read, not after it. A decision made from the rows of a
    // file that is no longer the one at the configured path is the wrong
    // decision, however carefully the rest of the pass is guarded.
    verifyDatabaseIdentity();
    // A token exchange found in flight is deliberately fenced before any
    // connection can be read. OAuth never retries a possibly-dispatched call.
    await oauth?.reconcile();
    if (reconciled && stagedRows().length === 0 && unpurgedRows().length === 0) return;
    await serialize(async () => {
      if (!reconciled) {
        // Latched after the pass, not before. A pass that failed did not happen,
        // and the next call has to run it rather than step over it.
        await endConnectionsWithoutMaterial();
        reconciled = true;
      }
      await clearStagedWrites();
      await purgeDisconnected();
    });
  };

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): ConnectionResultV1 | undefined => {
    const row = findModelConnectionByPlan(database, planId) ?? findToolConnectionByPlan(database, planId);
    if (row === undefined || row.lifecycleState === "staging") return undefined;
    // The durable record answers only for the change the owner confirmed. A row
    // carrying some other digest under this identifier is not this change.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    // A disconnect that still names credential material has not finished, and
    // recovery has already tried on the way in. So the answer is that it did
    // not apply, and it stays that answer until the material is gone. Falling
    // through instead would let one plan collect a different reason on each
    // attempt as the pending plan aged out under it.
    if (row.lifecycleState === "disconnected" && row.credentialLocator !== undefined) return rejectedResult(planId, "apply_failed");
    // The generation is the row's own, which is the number the first answer
    // carried, so a repeat is the same answer and not a later one. The digest
    // describes the authority as it is now, because that is what it is for: a
    // change made since is a change the owner should see.
    //
    // One row holds one plan, so a connection that was added and then ended
    // carries the ending. A repeat of the add is told the plan is not this
    // row's, which is true of the row, though the add did once apply.
    return { schema: "ConnectionResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: row.revision, currentStateDigest: authorityDigest(currentState()) };
  };

  /**
   * The change the owner asked for, as Connect will record it.
   *
   * Nothing here writes. It either returns a draft, its redacted command and
   * the lines the owner is shown, or the one reason the change was refused.
   */
  const planned = (command: PlannedCommandV1, secret: string | undefined): { readonly change: PlannedChange; readonly command: RedactedConnectionCommandV1; readonly changes: readonly string[] } | { readonly reason: "unsupported_in_c0" | "invalid_command" | "conflict" } => {
    if (command.kind === "disconnect") {
      // Only a live connection can be ended. An identifier that names nothing,
      // or names a connection the owner already ended, is not a change Connect
      // can make, and saying so is more use than a plan that cannot be applied.
      const state = currentState();
      const model = state.models.find((row) => row.connectionId === command.connectionId);
      const source = state.toolSources.find((row) => row.connectionId === command.connectionId);
      const draft: DisconnectDraft | undefined = model !== undefined
        ? { kind: "model", row: model }
        : source !== undefined ? { kind: "tool_source", row: source } : undefined;
      if (draft === undefined) return { reason: "invalid_command" };
      const held = draft.row.credentialKind === "api_key" ? "remove its API key from the macOS credential store" : "no credential was stored";
      return {
        change: { kind: "disconnect", draft },
        command: { kind: "disconnect", connectionId: command.connectionId },
        changes: draft.kind === "model"
          ? [`disconnect ${draft.row.label}`, `endpoint ${draft.row.endpoint}`, held, "your agents stop seeing the models it serves"]
          : [`disconnect ${draft.row.label}`, `address ${draft.row.source}`, held, "your agents stop seeing the tools it offers"],
      };
    }
    if (command.kind === "add_model") {
      const provider = command.provider.trim();
      const endpoint = normalizedAddress(command.endpoint.trim());
      if (provider.length === 0 || provider.length > maximumProviderLength) return { reason: "invalid_command" };
      if (endpoint === undefined) return { reason: "invalid_command" };
      const label = (command.label ?? defaultModelLabel(provider, endpoint)).trim();
      if (label.length === 0 || label.length > maximumLabelLength) return { reason: "invalid_command" };
      if (carriesSecret(secret, [provider, endpoint, label, command.endpoint]) || (command.credential.kind === "oauth" && command.credential.deliveryAudience !== undefined)) return { reason: "invalid_command" };
      if (findModelConnectionByEndpoint(database, endpoint) !== undefined) return { reason: "conflict" };
      // An unfinished write still holds the one endpoint. Saying so now is
      // truthful; a ready plan that cannot be applied is not.
      if (listStagedModelConnections(database).some((row) => row.endpoint === endpoint)) return { reason: "conflict" };
      return {
        change: { kind: "add", draft: { kind: "add_model", provider, endpoint, label }, credentialKind: command.credential.kind === "oauth" ? "api_key" : command.credential.kind, secret, ...(command.credential.kind === "oauth" ? { oauth: command.credential } : {}) },
        command: { kind: "add_model", provider, endpoint, label, credential: command.credential.kind === "oauth" ? { kind: "oauth", provider: command.credential.provider } : { kind: command.credential.kind } },
        changes: [
          `add model connection ${label}`,
          `provider ${provider}`,
          `endpoint ${endpoint}`,
          command.credential.kind === "api_key" ? "store one API key in the macOS credential store" : command.credential.kind === "oauth" ? `authorize ${command.credential.provider} in your system browser` : "no credential is stored",
          "check the endpoint answers before saving anything",
        ],
      };
    }
    // A protocol becomes eligible only when an injected adapter can normalize
    // it completely. The connection owner—not the adapter—still owns the
    // plan, OS credential lease, persistence and publication.
    if (!protocolRegistry.supports(command.protocol)) return { reason: "unsupported_in_c0" };
    const source = normalizedAddress(command.source.trim());
    if (source === undefined) return { reason: "invalid_command" };
    const label = (command.label ?? defaultSourceLabel(source)).trim();
    if (label.length === 0 || label.length > maximumLabelLength) return { reason: "invalid_command" };
    if (carriesSecret(secret, [source, label, command.source])) return { reason: "invalid_command" };
    const deliveryAudience = command.credential.kind === "oauth" ? normalizeOAuthAudience(command.credential.deliveryAudience) : undefined;
    if (command.credential.kind === "oauth" && (command.credential.deliveryAudience !== undefined && deliveryAudience === undefined || oauthAccountLabel(deliveryAudience) === undefined)) return { reason: "invalid_command" };
    // A source URL is configuration, not identity. Different owner grants may
    // deliberately point at one source, so only a plan/connection id is unique.
    return {
      change: { kind: "add", draft: { kind: "add_tool_source", protocol: command.protocol, source, label }, credentialKind: command.credential.kind === "oauth" ? "api_key" : command.credential.kind, secret, ...(command.credential.kind === "oauth" ? { oauth: command.credential } : {}) },
      command: { kind: "add_tool_source", protocol: command.protocol, source, label, credential: command.credential.kind === "oauth" ? { kind: "oauth", provider: command.credential.provider, ...(deliveryAudience === undefined ? {} : { deliveryAudience }) } : { kind: command.credential.kind } },
      changes: [
        `add tool source ${label}`,
        `address ${source}`,
        command.credential.kind === "api_key" ? "store one API key in the macOS credential store" : command.credential.kind === "oauth" ? `authorize ${command.credential.provider} in your system browser` : "no credential is stored",
        ...(deliveryAudience === undefined ? [] : [`send the OAuth grant only to ${deliveryAudience}`]),
        "read the list of tools the source offers before saving anything",
      ],
    };
  };

  /**
   * Creates a connection, in the owner's order.
   *
   * The row names the credential, the credential is written and read back, the
   * upstream is asked with the material as it was stored, and only then does the
   * row say connected. Every step before the last is recoverable.
   */
  const addConnection = async (plan: PendingPlan, change: Extract<PlannedChange, { readonly kind: "add" }>, state: AuthorityState, at: Date): Promise<ConnectionResultV1> => {
    const planId = plan.planId;
    const staged = findModelConnectionByPlan(database, planId) ?? findToolConnectionByPlan(database, planId);
    if (staged?.lifecycleState === "staging" && isOAuthAccountLabel(staged.accountLabel) && oauth !== undefined) {
      const challenge = await oauth.challengeForConnection(staged.connectionId);
      if (challenge !== undefined) return { schema: "ConnectionResultV1", status: "authorization_pending", planId, planDigest: plan.planDigest, operationId: challenge.operationId, authorizationUrl: challenge.authorizationUrl, expiresAt: challenge.expiresAt };
      const operation = await oauth.statusForConnection(staged.connectionId);
      if (operation.status !== "succeeded") return rejectedResult(planId, "apply_failed");
      const draft: ConnectionDraft = "provider" in staged
        ? { kind: "add_model", provider: staged.provider, endpoint: staged.endpoint, label: staged.label }
        : { kind: "add_tool_source", protocol: staged.protocol, source: staged.source, label: staged.label };
      const write = connectionWrite(draft, { database, models: probe, protocols: protocolRegistry, artifacts, planId, planDigest: plan.planDigest, connectionId: staged.connectionId, generation: staged.generation, revision: staged.revision, credentialKind: staged.credentialKind, credentialLocator: staged.credentialLocator, accountLabel: staged.accountLabel });
      const secret = await readConnectionSecret(credentials, staged);
      if (secret === undefined || !await write.verify(secret)) return rejectedResult(planId, "verification_failed");
      write.settle(at.toISOString());
      pending.delete(planId);
      const applied = write.appliedState(state);
      return { schema: "ConnectionResultV1", status: "applied", planId, planDigest: plan.planDigest, currentGeneration: authorityRevision(applied), currentStateDigest: authorityDigest(applied) };
    }
    // A staging row the last attempt could not clear still holds the unique
    // index on this upstream. Left alone it would turn every later attempt
    // into a constraint failure until the daemon restarts, so the unfinished
    // write is cleared here as well as at the next start.
    await clearStagedWrites();
    // The row must be able to name the credential that is about to exist. If
    // the file behind this handle is no longer the file at the configured
    // path, nothing durable can name it, so no material is created at all.
    verifyDatabaseIdentity();

    const connectionId = newId();
    const generation = 1;
    const locator = change.credentialKind === "api_key" ? credentialLocator(connectionId, change.oauth === undefined ? "api_key" : "oauth_grant", generation) : undefined;
    const stamp = at.toISOString();
    const write = connectionWrite(change.draft, {
      database,
      models: probe,
      protocols: protocolRegistry,
      artifacts,
      planId,
      planDigest: plan.planDigest,
      connectionId,
      generation,
      revision: nextAuthorityRevision(database),
      credentialKind: change.credentialKind,
      credentialLocator: locator?.account,
      ...(change.oauth === undefined ? {} : { accountLabel: oauthAccountLabel(change.oauth.deliveryAudience) }),
    });
    // The row names the credential before the credential exists. Everything
    // after this point is recoverable: the staging row is the durable record
    // of what to remove.
    write.stage(stamp);
    if (change.oauth !== undefined) {
      if (oauth === undefined || oauthRedirectUri === undefined || locator === undefined) {
        write.discard();
        return rejectedResult(planId, "apply_failed");
      }
      try {
        const challenge = await oauth.begin({
          connectionId,
          provider: change.oauth.provider,
          authorizationEndpoint: change.oauth.authorizationEndpoint,
          tokenEndpoint: change.oauth.tokenEndpoint,
          clientId: change.oauth.clientId,
          scopes: change.oauth.scopes,
          redirectUri: oauthRedirectUri,
          grantLocator: locator,
        });
        return { schema: "ConnectionResultV1", status: "authorization_pending", planId, planDigest: plan.planDigest, operationId: challenge.operationId, authorizationUrl: challenge.authorizationUrl, expiresAt: challenge.expiresAt };
      } catch {
        try { write.discard(); } catch { /* staging recovery owns a failed cleanup */ }
        return rejectedResult(planId, "apply_failed");
      }
    }
    let verified = false;
    try {
      if (locator !== undefined && change.secret !== undefined) await credentials.put(locator, change.secret);
      // The upstream is asked, with the material as it was stored, before
      // the owner is told their agents can use it.
      const stored = await readConnectionSecret(credentials, { connectionId, generation, credentialKind: change.credentialKind, credentialLocator: locator?.account, accountLabel: undefined });
      verified = (locator === undefined || stored !== undefined) && await write.verify(stored);
      if (verified) write.settle(stamp);
    } catch (error) {
      // A cleanup that itself fails is not discarded: the staging row stays,
      // so the next start recovers it, and the owner is told the real cause
      // rather than the second failure.
      try {
        if (locator !== undefined) await credentials.remove(locator);
        write.discard();
      } catch { /* the staging row is the durable retry */ }
      throw error;
    }
    if (!verified) {
      try {
        if (locator !== undefined) await credentials.remove(locator);
        write.discard();
      } catch { /* the staging row is the durable retry */ }
      pending.delete(planId);
      const failed = rejectedResult(planId, "verification_failed");
      refused.set(planId, failed);
      return failed;
    }
    pending.delete(planId);

    // Nothing that can fail runs after the change is durable. The answer is
    // built from what was just written, so a read that fails now cannot turn
    // a saved change into a reported failure.
    const applied = write.appliedState(state);
    return {
      schema: "ConnectionResultV1",
      status: "applied",
      planId,
      planDigest: plan.planDigest,
      currentGeneration: authorityRevision(applied),
      currentStateDigest: authorityDigest(applied),
    };
  };

  /**
   * Ends a connection.
   *
   * One durable write makes it ineligible and takes away everything it offered,
   * so no crash can leave a connection an agent can still reach. The credential
   * goes after that. The owner is told the change is applied once the material
   * is gone, not once the row was written, because the material is the part of a
   * disconnect that matters.
   */
  const endConnection = async (plan: PendingPlan, draft: DisconnectDraft, state: AuthorityState, at: Date): Promise<ConnectionResultV1> => {
    // Nothing durable is written to a database that is no longer the file at the
    // configured path, for the same reason a connection is not created in one.
    verifyDatabaseIdentity();
    const stamp = at.toISOString();
    const write = disconnectWrite(draft, { database, planId: plan.planId, planDigest: plan.planDigest, revision: nextAuthorityRevision(database) });
    write.end(stamp);
    const target = purgeTarget(draft.row);
    // A row naming material Connect cannot account for is ended and left
    // holding its pointer. The connection is over, and the owner is told the
    // removal did not happen, which is what is true.
    if (!target.ours) return rejectedResult(plan.planId, "apply_failed");
    try {
      if (target.locator !== undefined) await credentials.remove(target.locator);
      write.purged(stamp);
    } catch {
      // The row keeps its locator, so the next call finishes the purge. Saying
      // the disconnect is done while the owner's key is still stored is the one
      // thing this must never do.
      return rejectedResult(plan.planId, "apply_failed");
    }
    pending.delete(plan.planId);
    // The answer is built from what was just written, so a read that fails now
    // cannot turn a change that happened into a reported failure.
    const applied = write.appliedState(state);
    return {
      schema: "ConnectionResultV1",
      status: "applied",
      planId: plan.planId,
      planDigest: plan.planDigest,
      currentGeneration: authorityRevision(applied),
      currentStateDigest: authorityDigest(applied),
    };
  };

  return {
    snapshot: async (_query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => {
      await ensureRecovered();
      dropExpired(elapsedMs(), now().getTime());
      return snapshotOf(currentState());
    },

    prepare: async (command: ConnectionCommandV1): Promise<ConnectionPlanV1> => {
      await ensureRecovered();
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      const planId = newId();
      if (command.kind !== "add_model" && command.kind !== "add_tool_source" && command.kind !== "disconnect") return rejectedPlan(planId, "unsupported_in_c0");
      // Surrounding whitespace is refused rather than trimmed: the credential
      // store must hand back the exact bytes it was given, and a secret nobody
      // meant to type a space into is more likely a paste accident than a key.
      const credential = command.kind === "disconnect" ? { kind: "none" as const } : command.credential;
      if (credential.kind === "api_key" && (credential.value.length === 0 || credential.value.trim() !== credential.value)) return rejectedPlan(planId, "invalid_command");
      const secret = credential.kind === "api_key" ? credential.value : undefined;

      const outcome = planned(command, secret);
      if ("reason" in outcome) return rejectedPlan(planId, outcome.reason);

      const state = currentState();
      const expectedSourceDigest = authorityDigest(state);
      // Browser authorization has the same lifetime as the durable OAuth
      // operation. Normal confirmation plans stay deliberately short.
      const timeToLiveMs = outcome.change.kind === "add" && outcome.change.oauth !== undefined
        ? oauthPlanTimeToLiveMs
        : planTimeToLiveMs;
      const expiresAtMs = at.getTime() + timeToLiveMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const changeSummary = { redactedChanges: outcome.changes };
      const planDigest = digest(JSON.stringify({ planId, command: outcome.command, expiresAt, expectedGeneration: authorityRevision(state), expectedSourceDigest, changeSummary }));
      pending.set(planId, {
        planId,
        planDigest,
        deadlineMs: elapsedMs() + timeToLiveMs,
        issuedAtMs: at.getTime(),
        expiresAtMs,
        command: outcome.command,
        expectedSourceDigest,
        expectedRevision: authorityRevision(state),
        change: outcome.change,
      });
      return {
        schema: "ConnectionPlanV1",
        planId,
        status: "ready",
        command: outcome.command,
        planDigest,
        expiresAt,
        expectedGeneration: authorityRevision(state),
        expectedSourceDigest,
        changeSummary,
      };
    },

    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => {
      await ensureRecovered();
      return serialize(async () => {
        // What the owner confirmed is read before anything is looked up, so no
        // durable record can answer for a change that was never approved.
        if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId) return rejectedResult(planId, "invalid_confirmation");
        // The database answers next, so a lost response is answered with the
        // accepted outcome across a restart rather than repeated as a second
        // ambiguous effect.
        const already = settledResult(planId, confirmation.planDigest) ?? refused.get(planId);
        if (already !== undefined) return already;

        const at = now();
        let plan = pending.get(planId);
        const resumed = plan === undefined;
        if (plan === undefined) {
          const restored = await recoverOAuthPlan(database, oauth, planId, confirmation.planDigest);
          if (restored !== undefined) plan = {
            planId, planDigest: confirmation.planDigest,
            deadlineMs: Number.MAX_SAFE_INTEGER, issuedAtMs: Number.NEGATIVE_INFINITY, expiresAtMs: Number.MAX_SAFE_INTEGER,
            command: restored.command, expectedSourceDigest: restored.expectedSourceDigest, expectedRevision: restored.expectedRevision,
            change: { kind: "add", draft: restored.draft, credentialKind: "api_key", secret: undefined },
          };
        }
        if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
        if (!resumed && expired(plan, elapsedMs(), at.getTime())) { pending.delete(planId); return rejectedResult(planId, "plan_expired"); }
        if (confirmation.planDigest !== plan.planDigest) return rejectedResult(planId, "invalid_confirmation");
        // An approval carries the instant it was made. One from before the plan
        // existed, or from after it died, did not come from this interaction.
        const confirmedAtMs = Date.parse(confirmation.confirmedAt);
        if (!resumed && (!Number.isFinite(confirmedAtMs) || confirmedAtMs < plan.issuedAtMs - confirmationSkewMs || confirmedAtMs > plan.expiresAtMs + confirmationSkewMs)) return rejectedResult(planId, "invalid_confirmation");
        if (confirmation.decision === "deny") {
          if (resumed) return rejectedResult(planId, "invalid_confirmation");
          pending.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied;
        }

        const state = currentState();
        if (!resumed && (authorityDigest(state) !== plan.expectedSourceDigest || authorityRevision(state) !== plan.expectedRevision)) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }

        if (plan.change.kind === "disconnect") return endConnection(plan, plan.change.draft, state, at);
        return addConnection(plan, plan.change, state, at);
      });
    },
  };
};
