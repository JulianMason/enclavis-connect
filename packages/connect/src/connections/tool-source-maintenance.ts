import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { listCatalogueTools, listToolConnections, markToolSourceUnavailable, publishRefreshedToolSource, restoreToolSource } from "../internal/persistence/tool-connection-store.js";
import type { ProtocolRegistry } from "../internal/protocols/registry.js";

/**
 * Private Connections maintenance for a source that has already been accepted.
 * It never publishes a partial read: an unavailable source keeps its last
 * complete rows, while a complete changed read is one revisioned transaction.
 */
export interface ToolSourceMaintenance {
  run(): Promise<void>;
}

const digest = (value: unknown): string => createHash("sha256").update(JSON.stringify(value)).digest("hex");
const toolDigest = (tools: readonly { readonly operationKey: string; readonly label: string; readonly description: string; readonly inputSchema: string; readonly deliveryRecipe?: string }[]): string =>
  digest([...tools].map((tool) => [tool.operationKey, tool.label, tool.description, tool.inputSchema, tool.deliveryRecipe ?? ""]).sort((left, right) => left[0].localeCompare(right[0])));

export const createToolSourceMaintenance = ({ database, credentials, protocols, now = () => new Date() }: { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly protocols: ProtocolRegistry; readonly now?: () => Date }): ToolSourceMaintenance => {
  let running = false;
  return {
    run: async () => {
      if (running) return;
      running = true;
      try {
        for (const source of listToolConnections(database)) {
          if (!source.enabled || (source.lifecycleState !== "connected" && source.lifecycleState !== "verification_required")) continue;
          let secret: string | undefined;
          let discovered;
          try {
            secret = await readConnectionSecret(credentials, source);
            discovered = !needsConnectionSecret(source) || secret !== undefined ? await protocols.discover(source.protocol, source.source, secret) : undefined;
          } catch { discovered = undefined; }
          const stamp = now().toISOString();
          if (discovered === undefined || discovered.tools.length === 0 || secret !== undefined && secret.length >= 8 && JSON.stringify(discovered.tools).includes(secret)) {
            markToolSourceUnavailable(database, source, stamp);
            continue;
          }
          const current = listCatalogueTools(database).filter((tool) => tool.connectionId === source.connectionId && tool.connectionGeneration === source.generation);
          if (toolDigest(current) === toolDigest(discovered.tools)) restoreToolSource(database, source, stamp);
          else publishRefreshedToolSource(database, source, discovered.tools, nextAuthorityRevision(database), stamp);
        }
      } finally { running = false; }
    },
  };
};

export const startToolSourceMaintenance = (options: Parameters<typeof createToolSourceMaintenance>[0], intervalMs: number): void => {
  const maintenance = createToolSourceMaintenance(options);
  // Restart is a fresh opportunity to discover that an upstream changed or is
  // unavailable.  Waiting a whole cadence leaves an honest but stale
  // projection in front of the owner when the daemon already has everything
  // needed to check it now.  The coalescing guard in `run` makes this safe if
  // the first interval lands while the initial check is still in flight.
  void maintenance.run().catch(() => undefined);
  const timer = setInterval(() => { void maintenance.run().catch(() => undefined); }, intervalMs);
  timer.unref();
};
