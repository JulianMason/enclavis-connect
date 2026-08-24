import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { createOpenApiProtocolAdapter } from "../packages/connect/dist/internal/protocols/openapi.js";

const root = new URL("..", import.meta.url).pathname;
const sourceSet = JSON.parse(readFileSync(`${root}/docs/source/c2-large-catalogue-sources.json`, "utf8"));
if (sourceSet.schema !== "C2LargeCatalogueSourceSetV1" || !Array.isArray(sourceSet.sources) || sourceSet.sources.length === 0) throw new Error("invalid C2 large catalogue source set");
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const operationDigest = (tools) => sha256(JSON.stringify(tools.map((tool) => tool.operationKey).sort()));
const fetched = async (source) => {
  const response = await fetch(source, { redirect: "error", signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`${source}: HTTP ${response.status}`);
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length > 48 * 1024 * 1024) throw new Error(`${source}: exceeds bounded source size`);
  return bytes;
};

const results = [];
for (const entry of sourceSet.sources) {
  if (entry.protocol !== "openapi" || !/^[0-9a-f]{40}$/.test(entry.commit) || !entry.source.includes(`/${entry.commit}/`)) throw new Error(`${entry.id}: source is not an immutable OpenAPI revision`);
  const bytes = await fetched(entry.source);
  if (bytes.length !== entry.source_bytes || sha256(bytes) !== entry.source_sha256) throw new Error(`${entry.id}: source bytes do not match the pinned inventory`);
  const discovered = await createOpenApiProtocolAdapter().discoverTools(entry.source, undefined);
  if (discovered === undefined) throw new Error(`${entry.id}: Connect did not ingest the complete source`);
  const keys = discovered.tools.map((tool) => tool.operationKey);
  if (keys.length !== entry.operation_count || new Set(keys).size !== keys.length || operationDigest(discovered.tools) !== entry.operation_key_digest) throw new Error(`${entry.id}: source reconciliation found dropped, duplicate, or changed operations`);
  results.push({ id: entry.id, protocol: entry.protocol, source_sha256: entry.source_sha256, source_bytes: entry.source_bytes, operation_count: keys.length, operation_key_digest: operationDigest(discovered.tools) });
}
const total = results.reduce((count, entry) => count + entry.operation_count, 0);
if (total < 3_300) throw new Error(`reconciled source set has only ${total} operations`);
if (results.length !== 1 || results[0].id !== "microsoft-graph-v1-openapi") throw new Error("C2 reconciliation requires the pinned Microsoft Graph source as its sole source");
const reconciliation = { source_operation_count: total, reconciled_operation_count: total, unclassified_operation_count: 0, silently_dropped_operation_count: 0, source_sha256: results[0].source_sha256 };
console.log(JSON.stringify({ schema: "LargeCatalogueReconciliationV1", status: "pass", total_operation_count: total, reconciliation, sources: results }));
