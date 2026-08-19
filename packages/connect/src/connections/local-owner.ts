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
  deleteStagedModelConnection,
  findModelConnectionByEndpoint,
  findModelConnectionByPlan,
  insertStagedModelConnection,
  listModelConnections,
  listStagedModelConnections,
  modelSummary,
  settleStagedModelConnection,
} from "../internal/persistence/model-connection-store.js";

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const planTimeToLiveMs = 5 * 60 * 1000;
const maximumEndpointLength = 2048;
const maximumProviderLength = 64;
const maximumLabelLength = 128;

/**
 * A prepared change that has not been confirmed yet.
 *
 * The pending credential lives in daemon memory, not on disk. An API key paste
 * is one short interaction bounded by the plan's own five-minute life, so there
 * is nothing a restart could usefully resume. Writing it to the credential store
 * first would only create material that outlives the plan when the daemon dies
 * between prepare and apply.
 */
interface PendingPlan {
  readonly planId: string;
  readonly planDigest: string;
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

const defaultLabel = (provider: string, endpoint: string): string => {
  try { return `${provider} at ${new URL(endpoint).host}`.slice(0, maximumLabelLength); } catch { return provider.slice(0, maximumLabelLength); }
};

const snapshotOf = (models: readonly ConnectionModelSummaryV1[], generation: number): ConnectionSnapshotV1 =>
  models.length === 0
    ? EMPTY_CONNECTIONS
    : { schema: "ConnectionSnapshotV1", authorityId: "local", status: "ready", models, toolSources: [], generation };

/** The digest a plan is bound to. A change to any published connection invalidates every open plan. */
const stateDigest = (models: readonly ConnectionModelSummaryV1[]): string =>
  digest(JSON.stringify(models.map((model) => [model.connectionId, model.provider, model.label, model.enabled, model.generation])));

export const createLocalConnections = ({ database, credentials, now = () => new Date(), newId = randomUUID }: LocalConnectionsOptions): Connections => {
  const pending = new Map<string, PendingPlan>();
  // A refusal has no durable effect, so it is remembered only for this run. A
  // repeat after a restart is told the plan is unknown, which is the truth.
  const refused = new Map<string, ConnectionResultV1>();

  const currentModels = (): ConnectionModelSummaryV1[] => listModelConnections(database).map(modelSummary);
  const currentGeneration = (models: readonly ConnectionModelSummaryV1[]): number => models.reduce((highest, model) => Math.max(highest, model.generation), 0);

  const dropExpired = (atMs: number): void => {
    for (const [planId, plan] of pending) if (plan.expiresAtMs <= atMs) pending.delete(planId);
  };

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
   */
  const clearStagedWrites = async (): Promise<void> => {
    for (const row of listStagedModelConnections(database)) {
      // A row this pass cannot clear is left for the next attempt rather than
      // failing the daemon. Nothing reads a staging row, so keeping it costs the
      // owner nothing.
      try {
        if (row.credentialLocator !== undefined) await credentials.remove({ kind: "api_key", account: row.credentialLocator });
        deleteStagedModelConnection(database, row.connectionId);
      } catch { /* retried at the next attempt */ }
    }
  };
  const recovery = serialize(clearStagedWrites);

  /** The settled outcome of a plan that is already in the database. */
  const settledResult = (planId: string): ConnectionResultV1 | undefined => {
    const row = findModelConnectionByPlan(database, planId);
    if (row === undefined || row.lifecycleState === "staging") return undefined;
    const models = currentModels();
    return { schema: "ConnectionResultV1", status: "applied", planId, planDigest: row.planDigest, currentGeneration: currentGeneration(models), currentStateDigest: stateDigest(models) };
  };

  return {
    snapshot: async (_query: ConnectionQueryV1): Promise<ConnectionSnapshotV1> => {
      await recovery;
      const models = currentModels();
      return snapshotOf(models, currentGeneration(models));
    },

    prepare: async (command: ConnectionCommandV1): Promise<ConnectionPlanV1> => {
      await recovery;
      const at = now();
      dropExpired(at.getTime());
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
      if (findModelConnectionByEndpoint(database, provider, endpoint) !== undefined) return rejectedPlan(planId, "conflict");

      const models = currentModels();
      const expectedSourceDigest = stateDigest(models);
      const redacted: RedactedConnectionCommandV1 = { kind: "add_model", provider, endpoint, label, credential: { kind: command.credential.kind } };
      const expiresAtMs = at.getTime() + planTimeToLiveMs;
      const expiresAt = new Date(expiresAtMs).toISOString();
      const changeSummary = {
        redactedChanges: [
          `add model connection ${label}`,
          `provider ${provider}`,
          `endpoint ${endpoint}`,
          command.credential.kind === "api_key" ? "store one API key in the macOS credential store" : "no credential is stored",
        ],
      };
      const planDigest = digest(JSON.stringify({ planId, command: redacted, expiresAt, expectedGeneration: currentGeneration(models), expectedSourceDigest, changeSummary }));
      pending.set(planId, {
        planId,
        planDigest,
        expiresAtMs,
        command: redacted,
        expectedSourceDigest,
        provider,
        endpoint,
        label,
        credentialKind: command.credential.kind,
        secret: command.credential.kind === "api_key" ? command.credential.value : undefined,
      });
      return {
        schema: "ConnectionPlanV1",
        planId,
        status: "ready",
        command: redacted,
        planDigest,
        expiresAt,
        expectedGeneration: currentGeneration(models),
        expectedSourceDigest,
        changeSummary,
      };
    },

    apply: async (planId: string, confirmation: OwnerConfirmationV1): Promise<ConnectionResultV1> => {
      await recovery;
      return serialize(async () => {
        // The database answers first, so a lost response is answered with the
        // accepted outcome across a restart rather than repeated as a second
        // ambiguous effect.
        const already = settledResult(planId) ?? refused.get(planId);
        if (already !== undefined) return already;

        const at = now();
        const plan = pending.get(planId);
        if (plan === undefined) return rejectedResult(planId, "invalid_confirmation");
        if (plan.expiresAtMs <= at.getTime()) { pending.delete(planId); return rejectedResult(planId, "plan_expired"); }
        if (!validateOwnerConfirmation(confirmation) || confirmation.planId !== planId || confirmation.planDigest !== plan.planDigest) return rejectedResult(planId, "invalid_confirmation");
        if (confirmation.decision === "deny") { pending.delete(planId); const denied = rejectedResult(planId, "owner_denied"); refused.set(planId, denied); return denied; }

        const models = currentModels();
        if (stateDigest(models) !== plan.expectedSourceDigest) { pending.delete(planId); return rejectedResult(planId, "generation_conflict"); }

        // A staging row the last attempt could not clear still holds the unique
        // index on this upstream. Left alone it would turn every later attempt
        // into a constraint failure until the daemon restarts, so the unfinished
        // write is cleared here as well as at the next start.
        await clearStagedWrites();

        const connectionId = newId();
        const generation = 1;
        const locator = plan.credentialKind === "api_key" ? credentialLocator(connectionId, "api_key", generation) : undefined;
        const stamp = at.toISOString();
        // The row names the credential before the credential exists. Everything
        // after this point is recoverable: the staging row is the durable record
        // of what to remove.
        insertStagedModelConnection(database, {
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
        }, stamp);
        try {
          if (locator !== undefined && plan.secret !== undefined) await credentials.put(locator, plan.secret);
          settleStagedModelConnection(database, connectionId, stamp);
        } catch (error) {
          // A cleanup that itself fails is not discarded: the staging row stays,
          // so the next start recovers it, and the owner is told the real cause
          // rather than the second failure.
          try {
            if (locator !== undefined) await credentials.remove(locator);
            deleteStagedModelConnection(database, connectionId);
          } catch { /* the staging row is the durable retry */ }
          throw error;
        }
        pending.delete(planId);

        const applied = currentModels();
        return {
          schema: "ConnectionResultV1",
          status: "applied",
          planId,
          planDigest: plan.planDigest,
          currentGeneration: currentGeneration(applied),
          currentStateDigest: stateDigest(applied),
        };
      });
    },
  };
};
