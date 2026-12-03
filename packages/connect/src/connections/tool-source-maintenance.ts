import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { listCatalogueTools, listToolConnections, markToolSourceUnavailable, publishRefreshedToolSource, restoreToolSource, type ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import { recordConnectionCheck } from "../internal/persistence/model-connection-store.js";
import type { ProtocolRegistry } from "../internal/protocols/registry.js";
import { isMcpAppDocument, readMcpAppArtifact, storeMcpAppBundle } from "../internal/artifacts/mcp-app.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import type { ConnectionCheckOutcomeV1 } from "../contracts/types.js";
import { projectionChanged } from "../internal/persistence/projection-changes.js";
import { isBuiltToolsConnection } from "../internal/persistence/built-tool-store.js";

/**
 * Private Connections maintenance for a source that has already been accepted.
 * It never publishes a partial read: an unavailable source keeps its last
 * complete rows, while a complete changed read is one revisioned transaction.
 */
export interface ToolSourceMaintenance {
  run(): Promise<void>;
  /** Asks again each source that did not answer, once its wait is over. */
  retry(): Promise<void>;
}

/** The first wait before Connect asks a source that did not answer again. Each miss doubles it, up to the regular pass. */
const RETRY_FIRST_MS = 5_000;

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const appDigest = (tool: { readonly appResource?: { readonly bytes: Buffer }; readonly appArtifactId?: string }, artifacts: ArtifactStore | undefined): string => {
  if (tool.appResource !== undefined) return createHash("sha256").update(tool.appResource.bytes).digest("hex");
  if (tool.appArtifactId === undefined) return "";
  // The app reader resolves a bundle to its immutable HTML entry, whose digest
  // is exactly what source discovery will hash on the next pass.
  return readMcpAppArtifact(artifacts, tool.appArtifactId)?.sha256 ?? "corrupt-app-artifact";
};

const toolDigest = (tools: readonly { readonly operationKey: string; readonly label: string; readonly description: string; readonly inputSchema: string; readonly deliveryRecipe?: string; readonly appResource?: { readonly bytes: Buffer }; readonly appArtifactId?: string }[], artifacts: ArtifactStore | undefined): string =>
  digest([...tools].map((tool) => [tool.operationKey, tool.label, tool.description, tool.inputSchema, tool.deliveryRecipe ?? "", appDigest(tool, artifacts)]).sort((left, right) => left[0].localeCompare(right[0])));

export type ToolCheckParts = { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly protocols: ProtocolRegistry; readonly artifacts?: ArtifactStore; readonly now?: () => Date; readonly oauth?: OAuthOperations; readonly renewEarlyMs?: number };

export type ConnectionCheckOutcome = ConnectionCheckOutcomeV1;

const checksRunning = new WeakMap<DatabaseSync, Map<string, Promise<unknown>>>();
// When Connect next asks each source that did not answer. Any check of a source, the owner's too, starts its wait again from the first.
const retryWaits = new WeakMap<DatabaseSync, Map<string, { readonly at: number; readonly wait: number }>>();

/** Whether a check of this connection runs now. An upkeep pass skips such a connection. */
export const checkRunning = (database: DatabaseSync, connectionId: string): boolean => checksRunning.get(database)?.has(connectionId) === true;

/**
 * Runs one connection's check once the check already running for it ends, so
 * two checks of one connection never overlap and an older answer never lands last.
 */
export const checkAlone = <T>(database: DatabaseSync, connectionId: string, check: () => Promise<T>): Promise<T> => {
  let running = checksRunning.get(database);
  if (running === undefined) checksRunning.set(database, running = new Map());
  const mine = (running.get(connectionId) ?? Promise.resolve()).then(() => undefined, () => undefined).then(check);
  running.set(connectionId, mine);
  void mine.then(() => undefined, () => undefined).then(() => { if (running.get(connectionId) === mine) running.delete(connectionId); });
  return mine;
};

/** Asks one accepted tool source what it serves now and records when Connect asked. */
export const checkToolSource = async ({ database, credentials, protocols, artifacts, now = () => new Date(), oauth, renewEarlyMs }: ToolCheckParts, source: ToolConnectionRow): Promise<ConnectionCheckOutcome> => {
    // Built tools has no server to ask; its tools change only when the owner decides.
    if (isBuiltToolsConnection(source)) return "not_checked";
    const startedAt = Date.now();
    const trace = (event: string, bytes = 0): void => console.error(JSON.stringify({ event, sourceId: source.connectionId, protocol: source.protocol, elapsedMs: Date.now() - startedAt, bytes }));
    trace("maintenance_start");
    retryWaits.get(database)?.delete(source.connectionId);
    // A sign in is renewed here, before it runs out, so no call waits on it. A renewal that fails puts the source in Needs you.
    if (oauth !== undefined && isOAuthAccountLabel(source.accountLabel) && source.credentialLocator !== undefined) {
      const kept = await oauth.maintain({ connectionId: source.connectionId, grantLocator: { kind: "oauth_grant", account: source.credentialLocator }, ...(renewEarlyMs === undefined ? {} : { earlyMs: renewEarlyMs }) }).catch(() => undefined);
      if (kept?.status === "unavailable" && (kept.reason === "grant_ended" || kept.reason === "refresh_unavailable" || kept.reason === "refresh_failed" || kept.reason === "effect_unknown")) {
        const stamp = now().toISOString();
        // A sign in that ran out with nothing to renew it is over, the same as one the provider ended.
        const outcome = kept.reason === "grant_ended" || kept.reason === "refresh_unavailable" ? "credential_rejected" : "no_answer";
        markToolSourceUnavailable(database, source, stamp);
        recordConnectionCheck(database, source.connectionId, stamp, outcome);
        return outcome;
      }
    }
    let secret: string | undefined;
    // A key Connect cannot read means nothing is sent, so the source and its last check stay as they were.
    try { secret = await readConnectionSecret(credentials, source); } catch { return "not_checked"; }
    if (needsConnectionSecret(source) && secret === undefined) return "not_checked";
    let discovered;
    try { discovered = await protocols.discover(source.protocol, source.source, secret); } catch { discovered = undefined; }
    const bytes = discovered?.tools.reduce((total, tool) => total + Buffer.byteLength(tool.operationKey) + Buffer.byteLength(tool.label) + Buffer.byteLength(tool.description) + Buffer.byteLength(tool.inputSchema) + Buffer.byteLength(tool.deliveryRecipe ?? "") + (tool.appResource?.bytes.byteLength ?? 0), 0) ?? 0;
    if (discovered !== undefined) trace("tool_snapshot_received", bytes);
    const stamp = now().toISOString();
    if (discovered === undefined || discovered.tools.length === 0
      || secret !== undefined && secret.length >= 8 && (JSON.stringify(discovered.tools).includes(secret) || discovered.tools.some((tool) => tool.appResource?.bytes.includes(Buffer.from(secret, "utf8"))))
      || discovered.tools.some((tool) => tool.appResource !== undefined && (artifacts === undefined || !isMcpAppDocument(tool.appResource.bytes, tool.appResource.mediaType)))) {
      markToolSourceUnavailable(database, source, stamp);
      recordConnectionCheck(database, source.connectionId, stamp, "no_answer");
      return "no_answer";
    }
    const current = listCatalogueTools(database).filter((tool) => tool.connectionId === source.connectionId && tool.connectionGeneration === source.generation);
    if (toolDigest(current, artifacts) === toolDigest(discovered.tools, artifacts)) restoreToolSource(database, source, stamp);
    else publishRefreshedToolSource(database, source, discovered.tools.map((tool) => ({
      operationKey: tool.operationKey,
      label: tool.label,
      description: tool.description,
      inputSchema: tool.inputSchema,
      deliveryRecipe: tool.deliveryRecipe,
      appArtifactId: tool.appResource === undefined ? undefined : storeMcpAppBundle(artifacts!, tool.appResource.bytes, tool.appResource.mediaType, `${source.label}: ${tool.label}`, stamp),
    })), stamp);
    trace("tool_snapshot_applied", bytes);
    recordConnectionCheck(database, source.connectionId, stamp, "answered");
    return "answered";
};

export const createToolSourceMaintenance = (given: ToolCheckParts, longestWaitMs = 5 * 60_000): ToolSourceMaintenance => {
  // Each pass renews a sign in that would run out before the next one.
  const parts = { ...given, renewEarlyMs: longestWaitMs };
  let running = false;
  let retrying = false;
  const waits = retryWaits.get(given.database) ?? new Map<string, { readonly at: number; readonly wait: number }>();
  retryWaits.set(given.database, waits);
  return {
    retry: async () => {
      if (retrying) return;
      retrying = true;
      let recorded = false;
      try {
        const unanswered = listToolConnections(parts.database).filter((source) => source.enabled && source.lifecycleState === "verification_required");
        for (const id of waits.keys()) if (!unanswered.some((source) => source.connectionId === id)) waits.delete(id);
        for (const source of unanswered) {
          const waited = waits.get(source.connectionId);
          if (waited === undefined) { waits.set(source.connectionId, { at: Date.now() + RETRY_FIRST_MS, wait: RETRY_FIRST_MS }); continue; }
          if (Date.now() < waited.at || checkRunning(parts.database, source.connectionId)) continue;
          const outcome = await checkAlone(parts.database, source.connectionId, () => checkToolSource(parts, source));
          if (outcome !== "not_checked") recorded = true;
          const wait = Math.min(waited.wait * 2, longestWaitMs);
          if (outcome === "answered") waits.delete(source.connectionId); else waits.set(source.connectionId, { at: Date.now() + wait, wait });
        }
      } finally { retrying = false; if (recorded) projectionChanged(parts.database); }
    },
    run: async () => {
      if (running) return;
      running = true;
      // A pass that recorded any check tells a waiting window once, at its end, since each check moves the time the window shows.
      let recorded = false;
      try {
        for (const source of listToolConnections(parts.database)) {
          // A source that did not answer is asked only by retry, so its wait holds.
          if (!source.enabled || source.lifecycleState !== "connected" || checkRunning(parts.database, source.connectionId)) continue;
          if (await checkAlone(parts.database, source.connectionId, () => checkToolSource(parts, source)) !== "not_checked") recorded = true;
        }
      } finally { running = false; if (recorded) projectionChanged(parts.database); }
    },
  };
};

export const startToolSourceMaintenance = (options: Parameters<typeof createToolSourceMaintenance>[0], intervalMs: number): void => {
  const maintenance = createToolSourceMaintenance(options, intervalMs);
  // Restart is a fresh opportunity to discover that an upstream changed or is
  // unavailable.  Waiting a whole cadence leaves an honest but stale
  // projection in front of the owner when the daemon already has everything
  // needed to check it now.  The coalescing guard in `run` makes this safe if
  // the first interval lands while the initial check is still in flight.
  void maintenance.run().catch(() => undefined);
  const timer = setInterval(() => { void maintenance.run().catch(() => undefined); }, intervalMs);
  timer.unref();
  // A source that stopped answering is asked again soon, and less often each time it still does not answer.
  setInterval(() => { void maintenance.retry().catch(() => undefined); }, Math.min(RETRY_FIRST_MS, intervalMs)).unref();
};
