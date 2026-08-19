import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { EMPTY_CONNECTIONS } from "../contracts/empty.js";
import { validateOwnerConfirmation } from "../contracts/validation.js";
import type { Connections } from "./index.js";
import type {
  ConnectionCommandV1,
  ConnectionModelSummaryV1,
  ConnectionPlanV1,
  ConnectionQueryV1,
  ConnectionResultV1,
  ConnectionSnapshotV1,
  OwnerConfirmationV1,
  RedactedConnectionCommandV1,
  ResultRejectReasonV1,
} from "../contracts/types.js";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import {
  deleteModelConnectionByPlan,
  deleteStagedModelConnection,
  findModelConnectionByEndpoint,
  findModelConnectionByPlan,
  insertStagedModelConnection,
  listModelConnections,
  listStagedModelConnections,
  modelSummary,
  nextModelConnectionRevision,
  settleStagedModelConnection,
  type ModelConnectionRow,
} from "../internal/persistence/model-connection-store.js";
import { createHttpUpstreamProbe, type UpstreamProbe } from "../internal/upstream/model-probe.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const planTimeToLiveMs = 5 * 60 * 1000;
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
  readonly provider: string;
  readonly endpoint: string;
  readonly label: string;
  readonly credentialKind: "api_key" | "none";
  readonly secret: string | undefined;
}

export interface LocalConnectionsOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly probe?: UpstreamProbe;
  /** Throws when the open database is no longer the file at the configured path. */
  readonly verifyDatabaseIdentity?: () => void;
  readonly now?: () => Date;
  readonly newId?: () => string;
}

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
const normalizedEndpoint = (endpoint: string): string | undefined => {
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

const defaultLabel = (provider: string, endpoint: string): string => {
  try { return `${provider} at ${new URL(endpoint).host}`.slice(0, maximumLabelLength); } catch { return provider.slice(0, maximumLabelLength); }
};

const snapshotOf = (models: readonly ConnectionModelSummaryV1[], generation: number): ConnectionSnapshotV1 =>
  models.length === 0
    ? EMPTY_CONNECTIONS
    : { schema: "ConnectionSnapshotV1", authorityId: "local", status: "ready", models, toolSources: [], generation };

/**
 * The digest a plan is bound to.
 *
 * Everything that decides where the key is sent and which stored item is used
 * is in here, not only what the owner can see. A change to any of it invalidates
 * every open plan.
 */
const stateDigest = (rows: readonly ModelConnectionRow[]): string =>
  digest(JSON.stringify(rows.map((row) => [
    row.connectionId, row.provider, row.endpoint, row.label, row.enabled,
    row.generation, row.revision, row.lifecycleState, row.credentialKind, row.credentialLocator ?? null,
  ])));

export const createLocalConnections = ({
  database,
  credentials,
  probe = createHttpUpstreamProbe(),
  verifyDatabaseIdentity = () => undefined,
  now = () => new Date(),
  newId = randomUUID,
}: LocalConnectionsOptions): Connections => {
  const pending = new Map<string, PendingPlan>();
  // A refusal has no durable effect, so it is remembered only for this run. A
  // repeat after a restart is told the plan is unknown, which is the truth.
  const refused = new Map<string, ConnectionResultV1>();

  const currentRows = (): readonly ModelConnectionRow[] => listModelConnections(database);
  const currentRevision = (rows: readonly ModelConnectionRow[]): number => rows.reduce((highest, row) => Math.max(highest, row.revision), 0);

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
    for (const row of listStagedModelConnections(database)) {
      // A row this pass cannot clear is left for the next attempt rather than
      // failing the daemon. Nothing reads a staging row, so keeping it costs the
      // owner nothing.
      try {
        const derived = row.credentialKind === "api_key" ? credentialLocator(row.connectionId, "api_key", row.generation).account : undefined;
        if (row.credentialLocator !== undefined && row.credentialLocator === derived) await credentials.remove({ kind: "api_key", account: row.credentialLocator });
        deleteStagedModelConnection(database, row.connectionId);
      } catch { /* retried at the next attempt */ }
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
  const ensureRecovered = async (): Promise<void> => {
    if (listStagedModelConnections(database).length === 0) return;
    await serialize(clearStagedWrites);
  };

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string, planDigest: string): ConnectionResultV1 | undefined => {
    const row = findModelConnectionByPlan(database, planId);
    if (row === undefined || row.lifecycleState === "staging") return undefined;
    // The durable record answers only for the change the owner confirmed. A row
    // carrying some other digest under this identifier is not this change.
    if (row.planDigest !== planDigest) return rejectedResult(planId, "invalid_confirmation");
    const rows = currentRows();
    return { schema: "ConnectionResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: currentRevision(rows), currentStateDigest: stateDigest(rows) };
  };

  return {
    snapshot: async (_query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => {
      await ensureRecovered();
      dropExpired(elapsedMs(), now().getTime());
      const rows = currentRows();
      return snapshotOf(rows.map(modelSummary), currentRevision(rows));
    },

    prepare: async (command: ConnectionCommandV1): Promise<ConnectionPlanV1> => {
      await ensureRecovered();
      const at = now();
      dropExpired(elapsedMs(), at.getTime());
      const planId = newId();
      if (command.kind !== "add_model") return rejectedPlan(planId, "unsupported_in_c0");

      const provider = command.provider.trim();
      const endpoint = normalizedEndpoint(command.endpoint.trim());
      if (provider.length === 0 || provider.length > maximumProviderLength) return rejectedPlan(planId, "invalid_command");
      if (endpoint === undefined) return rejectedPlan(planId, "invalid_command");
      const label = (command.label ?? defaultLabel(provider, endpoint)).trim();
      if (label.length === 0 || label.length > maximumLabelLength) return rejectedPlan(planId, "invalid_command");
      // Surrounding whitespace is refused rather than trimmed: the credential
      // store must hand back the exact bytes it was given, and a secret nobody
      // meant to type a space into is more likely a paste accident than a key.
      if (command.credential.kind === "api_key" && (command.credential.value.length === 0 || command.credential.value.trim() !== command.credential.value)) return rejectedPlan(planId, "invalid_command");
      const secret = command.credential.kind === "api_key" ? command.credential.value : undefined;
      if (carriesSecret(secret, [provider, endpoint, label, command.endpoint])) return rejectedPlan(planId, "invalid_command");
      if (findModelConnectionByEndpoint(database, endpoint) !== undefined) return rejectedPlan(planId, "conflict");
      // An unfinished write still holds the one endpoint. Saying so now is
      // truthful; a ready plan that cannot be applied is not.
      if (listStagedModelConnections(database).some((row) => row.endpoint === endpoint)) return rejectedPlan(planId, "conflict");

      const rows = currentRows();
      const expectedSourceDigest = stateDigest(rows);
      const redacted: RedactedConnectionCommandV1 = { kind: "add_model", provider, endpoint, label, credential: { kind: command.credential.kind } };
      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const changeSummary = {
        redactedChanges: [
          `add model connection ${label}`,
          `provider ${provider}`,
          `endpoint ${endpoint}`,
          command.credential.kind === "api_key" ? "store one API key in the macOS credential store" : "no credential is stored",
          "check the endpoint answers before saving anything",
        ],
      };
      const planDigest = digest(JSON.stringify({ planId, command: redacted, expiresAt, expectedGeneration: currentRevision(rows), expectedSourceDigest, changeSummary }));
      pending.set(planId, {
        planId,
        planDigest,
        deadlineMs: elapsedMs() + planTimeToLiveMs,
        issuedAtMs: at.getTime(),
        expiresAtMs,
        command: redacted,
        expectedSourceDigest,
        provider,
        endpoint,
        label,
        credentialKind: command.credential.kind,
        secret,
      });
      return {
        schema: "ConnectionPlanV1",
        planId,
        status: "ready",
        command: redacted,
        planDigest,
        expiresAt,
        expectedGeneration: currentRevision(rows),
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
        const plan = pending.get(planId);
        if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
        if (expired(plan, elapsedMs(), at.getTime())) { pending.delete(planId); return rejectedResult(planId, "plan_expired"); }
        if (confirmation.planDigest !== plan.planDigest) return rejectedResult(planId, "invalid_confirmation");
        // An approval carries the instant it was made. One from before the plan
        // existed, or from after it died, did not come from this interaction.
        const confirmedAtMs = Date.parse(confirmation.confirmedAt);
        if (!Number.isFinite(confirmedAtMs) || confirmedAtMs < plan.issuedAtMs - confirmationSkewMs || confirmedAtMs > plan.expiresAtMs + confirmationSkewMs) return rejectedResult(planId, "invalid_confirmation");
        if (confirmation.decision === "deny") { pending.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied; }

        const rows = currentRows();
        if (stateDigest(rows) !== plan.expectedSourceDigest) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }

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
        const locator = plan.credentialKind === "api_key" ? credentialLocator(connectionId, "api_key", generation) : undefined;
        const stamp = at.toISOString();
        const staged: ModelConnectionRow = {
          connectionId,
          provider: plan.provider,
          endpoint: plan.endpoint,
          label: plan.label,
          enabled: true,
          generation,
          lifecycleState: "staging",
          credentialKind: plan.credentialKind,
          credentialLocator: locator?.account,
          accountLabel: undefined,
          planId,
          planDigest: plan.planDigest,
          revision: nextModelConnectionRevision(database),
        };
        // The row names the credential before the credential exists. Everything
        // after this point is recoverable: the staging row is the durable record
        // of what to remove.
        insertStagedModelConnection(database, staged, stamp);
        let verified = false;
        try {
          if (locator !== undefined && plan.secret !== undefined) await credentials.put(locator, plan.secret);
          // The endpoint is asked, with the material as it was stored, before
          // the owner is told their agents can use this model.
          const stored = locator === undefined ? undefined : await credentials.read(locator);
          verified = (locator === undefined || stored !== undefined) && await probe.checkModelEndpoint(plan.endpoint, stored);
          if (verified) settleStagedModelConnection(database, connectionId, stamp);
        } catch (error) {
          // A cleanup that itself fails is not discarded: the staging row stays,
          // so the next start recovers it, and the owner is told the real cause
          // rather than the second failure.
          try {
            if (locator !== undefined) await credentials.remove(locator);
            deleteModelConnectionByPlan(database, planId);
          } catch { /* the staging row is the durable retry */ }
          throw error;
        }
        if (!verified) {
          try {
            if (locator !== undefined) await credentials.remove(locator);
            deleteModelConnectionByPlan(database, planId);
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
        // The new row is the newest write, so it belongs at the end of the list
        // the database itself reads back in creation order.
        const applied: readonly ModelConnectionRow[] = [...rows, { ...staged, lifecycleState: "connected" }];
        return {
          schema: "ConnectionResultV1",
          status: "applied",
          planId,
          planDigest: plan.planDigest,
          currentGeneration: currentRevision(applied),
          currentStateDigest: stateDigest(applied),
        };
      });
    },
  };
};
