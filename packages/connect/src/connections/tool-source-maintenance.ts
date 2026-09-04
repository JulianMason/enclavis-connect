import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { needsConnectionSecret, readConnectionSecret } from "../internal/credentials/connection-secret.js";
import type { CredentialStore } from "../internal/credentials/os-credential-store.js";
import { nextAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { listCatalogueTools, listToolConnections, markToolSourceUnavailable, publishRefreshedToolSource, restoreToolSource } from "../internal/persistence/tool-connection-store.js";
import type { ProtocolRegistry } from "../internal/protocols/registry.js";
import { isMcpAppDocument, readMcpAppArtifact, storeMcpAppBundle } from "../internal/artifacts/mcp-app.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";

/**
 * Private Connections maintenance for a source that has already been accepted.
 * It never publishes a partial read: an unavailable source keeps its last
 * complete rows, while a complete changed read is one revisioned transaction.
 */
export interface ToolSourceMaintenance {
  run(): Promise<void>;
}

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

export const createToolSourceMaintenance = ({ database, credentials, protocols, artifacts, now = () => new Date() }: { readonly database: DatabaseSync; readonly credentials: CredentialStore; readonly protocols: ProtocolRegistry; readonly artifacts?: ArtifactStore; readonly now?: () => Date }): ToolSourceMaintenance => {
  let running = false;
  return {
    run: async () => {
      if (running) return;
      running = true;
      try {
        for (const source of listToolConnections(database)) {
          if (!source.enabled || (source.lifecycleState !== "connected" && source.lifecycleState !== "verification_required")) continue;
          const startedAt = Date.now();
          const trace = (event: string, bytes = 0): void => console.error(JSON.stringify({ event, sourceId: source.connectionId, protocol: source.protocol, elapsedMs: Date.now() - startedAt, bytes }));
          trace("tool_source_maintenance_start");
          let secret: string | undefined;
          let discovered;
          try {
            secret = await readConnectionSecret(credentials, source);
            discovered = !needsConnectionSecret(source) || secret !== undefined ? await protocols.discover(source.protocol, source.source, secret) : undefined;
          } catch { discovered = undefined; }
          const bytes = discovered?.tools.reduce((total, tool) => total + Buffer.byteLength(tool.operationKey) + Buffer.byteLength(tool.label) + Buffer.byteLength(tool.description) + Buffer.byteLength(tool.inputSchema) + Buffer.byteLength(tool.deliveryRecipe ?? "") + (tool.appResource?.bytes.byteLength ?? 0), 0) ?? 0;
          trace("tool_source_maintenance_download_done", bytes);
          const stamp = now().toISOString();
          if (discovered === undefined || discovered.tools.length === 0
            || secret !== undefined && secret.length >= 8 && (JSON.stringify(discovered.tools).includes(secret) || discovered.tools.some((tool) => tool.appResource?.bytes.includes(Buffer.from(secret, "utf8"))))
            || discovered.tools.some((tool) => tool.appResource !== undefined && (artifacts === undefined || !isMcpAppDocument(tool.appResource.bytes, tool.appResource.mediaType)))) {
            trace("tool_source_maintenance_parse_done", bytes);
            markToolSourceUnavailable(database, source, stamp);
            continue;
          }
          trace("tool_source_maintenance_parse_done", bytes);
          const current = listCatalogueTools(database).filter((tool) => tool.connectionId === source.connectionId && tool.connectionGeneration === source.generation);
          if (toolDigest(current, artifacts) === toolDigest(discovered.tools, artifacts)) restoreToolSource(database, source, stamp);
          else publishRefreshedToolSource(database, source, discovered.tools.map((tool) => ({
            operationKey: tool.operationKey,
            label: tool.label,
            description: tool.description,
            inputSchema: tool.inputSchema,
            deliveryRecipe: tool.deliveryRecipe,
            appArtifactId: tool.appResource === undefined ? undefined : storeMcpAppBundle(artifacts!, tool.appResource.bytes, tool.appResource.mediaType, `${source.label}: ${tool.label}`, stamp),
          })), nextAuthorityRevision(database), stamp);
          trace("tool_source_maintenance_publish_done", bytes);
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
