import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../internal/background-clock.js";
import { cloudConnectionOf } from "../internal/credentials/cloud-lease.js";
import { keyConnectionOf } from "../internal/credentials/enclavis-keys.js";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { OAuthOperations } from "../internal/credentials/oauth-operations.js";
import { isOAuthAccountLabel } from "../internal/credentials/oauth-audience.js";
import { listCatalogueTools, listToolConnections, markToolSourceUnavailable, publishRefreshedToolSource, restoreToolSource, type ToolConnectionRow } from "../internal/persistence/tool-connection-store.js";
import { recordConnectionCheck } from "../internal/persistence/model-connection-store.js";
import { endRulesOnToolChange } from "../internal/persistence/approval-rule-store.js";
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
    // An account the Enclavis team cloud offered changes only with its next offer, and a key from Enclavis has no tools to ask for.
    if (cloudConnectionOf(source.accountLabel) !== undefined || keyConnectionOf(source.accountLabel) !== undefined) return "not_checked";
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
    else {
      // The source, not the owner, changed what a tool takes, whether it reads or writes (its recipe) or what it says it does, so its Always allow ends and the next call asks again.
      endRulesOnToolChange(database, source.connectionId, current.filter((tool) => { const fresh = discovered.tools.find((next) => next.operationKey === tool.operationKey); return fresh === undefined || fresh.inputSchema !== tool.inputSchema || fresh.description !== tool.description || (fresh.deliveryRecipe ?? "") !== (tool.deliveryRecipe ?? ""); }).map((tool) => tool.operationKey), stamp);
      publishRefreshedToolSource(database, source, discovered.tools.map((tool) => ({
      operationKey: tool.operationKey,
      label: tool.label,
      description: tool.description,
      inputSchema: tool.inputSchema,
      deliveryRecipe: tool.deliveryRecipe,
      appArtifactId: tool.appResource === undefined ? undefined : storeMcpAppBundle(artifacts!, tool.appResource.bytes, tool.appResource.mediaType, `${source.label}: ${tool.label}`, stamp),
    })), stamp);
    }
    recordConnectionCheck(database, source.connectionId, stamp, "answered");
    return "answered";
};

export const createToolSourceMaintenance = (given: ToolCheckParts, longestWaitMs = 5 * 60_000): ToolSourceMaintenance => {
  // Each pass renews a sign in that would run out before the next one.
  const parts = { ...given, renewEarlyMs: longestWaitMs };
  const waits = retryWaits.get(given.database) ?? new Map<string, { readonly at: number; readonly wait: number }>();
  retryWaits.set(given.database, waits);
  return {
    retry: async () => {
      let recorded = false;
      try {
        const unanswered = listToolConnections(parts.database).filter((source) => source.enabled && source.lifecycleState === "verification_required");
        for (const id of waits.keys()) if (!unanswered.some((source) => source.connectionId === id)) waits.delete(id);
        for (const source of unanswered) {
          const waited = waits.get(source.connectionId);
          if (waited === undefined) { const first = Math.min(RETRY_FIRST_MS, longestWaitMs); waits.set(source.connectionId, { at: Date.now() + first, wait: first }); continue; }
          if (Date.now() < waited.at || checkRunning(parts.database, source.connectionId)) continue;
          const outcome = await checkAlone(parts.database, source.connectionId, () => checkToolSource(parts, source));
          if (outcome !== "not_checked") recorded = true;
          const wait = Math.min(waited.wait * 2, longestWaitMs);
          if (outcome === "answered") waits.delete(source.connectionId); else waits.set(source.connectionId, { at: Date.now() + wait, wait });
        }
      } finally { if (recorded) projectionChanged(parts.database); }
    },
    run: async () => {
      // A pass that recorded any check tells a waiting window once, at its end, since each check moves the time the window shows.
      let recorded = false;
      try {
        for (const source of listToolConnections(parts.database)) {
          // A source that did not answer is asked only by retry, so its wait holds.
          if (!source.enabled || source.lifecycleState !== "connected" || checkRunning(parts.database, source.connectionId)) continue;
          if (await checkAlone(parts.database, source.connectionId, () => checkToolSource(parts, source)) !== "not_checked") recorded = true;
        }
      } finally { if (recorded) projectionChanged(parts.database); }
    },
  };
};

export const startToolSourceMaintenance = (clock: BackgroundClock, options: Parameters<typeof createToolSourceMaintenance>[0], intervalMs: number): void => {
  const maintenance = createToolSourceMaintenance(options, intervalMs);
  // Restart is a fresh opportunity to discover that an upstream changed or is
  // unavailable.  Waiting a whole cadence leaves an honest but stale
  // projection in front of the owner when the daemon already has everything
  // needed to check it now.
  clock.every({ name: "tool_source_refresh_failed", everyMs: intervalMs, now: true, quiet: true, run: maintenance.run });
  // A source that stopped answering is asked again soon, and less often each time it still does not answer.
  clock.every({ name: "tool_source_retry_failed", everyMs: Math.min(RETRY_FIRST_MS, intervalMs), quiet: true, run: maintenance.retry });
};
