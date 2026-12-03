import { createHash } from "node:crypto";
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import { canonicalJson } from "../canonical-json.js";
import type { MigrationStep } from "./migrations.js";

interface LegacyConductorProjectionRow {
  readonly invocation_id: SQLOutputValue;
  readonly resource_address: SQLOutputValue;
  readonly input_digest: SQLOutputValue;
  readonly result_inline: SQLOutputValue;
  readonly result_sha256: SQLOutputValue;
  readonly result_media_type: SQLOutputValue;
  readonly result_size: SQLOutputValue;
}
interface LegacyConductorAddress {
  readonly scope: "callback" | "program";
  readonly operation: "search" | "describe" | "run";
}
interface HostedProjectionV1 { readonly stableProjection: unknown; readonly contentDigest: string; }
const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
const sha256 = (value: string): string => createHash("sha256").update(value).digest("hex");
const legacyConductorAddress = (resourceAddress: unknown): LegacyConductorAddress | undefined => {
  if (typeof resourceAddress !== "string") return undefined;
  let parsed: unknown;
  try { parsed = JSON.parse(resourceAddress) as unknown; } catch { if (resourceAddress.includes("Conductor")) throw new Error("a legacy Conductor invocation has an unreadable address"); return undefined; }
  const address = asRecord(parsed);
  if (address?.schema !== "ConductorAddressV1" && address?.schema !== "ConductorCallbackAddressV1") return undefined;
  if (canonicalJson(parsed) !== resourceAddress) throw new Error("a legacy Conductor invocation has a non-canonical address");
  if (address.authorityId !== "local" || typeof address.operationKey !== "string") throw new Error("a legacy Conductor invocation has an invalid address");
  if (address.schema === "ConductorAddressV1" && address.operationKey === "run") return { scope: "program", operation: "run" };
  if (address.schema === "ConductorCallbackAddressV1" && (address.operationKey === "search" || address.operationKey === "describe")) return { scope: "callback", operation: address.operationKey };
  throw new Error("a legacy Conductor invocation names an unsupported operation");
};
/** Resource summaries have no schema tag, so recognise their full address-bearing shape. */
const isHostedSummary = (value: unknown): boolean => {
  const record = asRecord(value);
  if (record === undefined) return false;
  const address = asRecord(record.address);
  return typeof record.label === "string" && typeof record.description === "string" && address?.schema === "ResourceAddressV1" && address.authorityId === "enclavis";
};
const hostedProjection = (value: unknown): HostedProjectionV1 | undefined => {
  const hosted: unknown[] = [];
  let remaining = 100_000;
  const project = (current: unknown): unknown => {
    if (remaining-- <= 0) throw new Error("a legacy hosted projection exceeds the bounded canonical value limit");
    if (isHostedSummary(current)) { hosted.push(current); return { schema: "ConductorHostedSummaryPlaceholderV1" }; }
    if (Array.isArray(current)) return current.map(project);
    const record = asRecord(current);
    if (record === undefined) return current;
    const projected: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (record.schema === "SearchPageV1" && (key === "authorityRevision" || key === "nextCursor")) continue;
      projected[key] = project(item);
    }
    return projected;
  };
  const stableProjection = project(value);
  const hostedCanonical = canonicalJson(hosted);
  return hosted.length === 0 || hostedCanonical === undefined ? undefined : { stableProjection, contentDigest: sha256(hostedCanonical) };
};
/** Removes pre-v61 remote projection bytes without changing the invocation's identity or lifecycle. */
export const normalizeLegacyConductorHostedProjections = (db: DatabaseSync): void => {
  const rows = db.prepare("SELECT invocation_id, resource_address, input_digest, result_inline, result_sha256, result_media_type, result_size FROM invocations WHERE lifecycle_state = 'succeeded' AND result_inline IS NOT NULL").all() as unknown as readonly LegacyConductorProjectionRow[];
  const update = db.prepare("UPDATE invocations SET result_inline = ?, result_sha256 = ?, result_size = ? WHERE invocation_id = ? AND lifecycle_state = 'succeeded' AND result_inline = ?");
  for (const row of rows) {
    const address = legacyConductorAddress(row.resource_address);
    if (address === undefined) continue;
    if (typeof row.invocation_id !== "string" || !/^[0-9a-f]{64}$/.test(row.invocation_id) || typeof row.input_digest !== "string" || !/^[0-9a-f]{64}$/.test(row.input_digest) || typeof row.result_inline !== "string" || typeof row.result_sha256 !== "string" || !/^[0-9a-f]{64}$/.test(row.result_sha256) || row.result_media_type !== "application/json" || !Number.isSafeInteger(row.result_size)) throw new Error("a legacy Conductor invocation has malformed durable result fields");
    let result: unknown;
    try { result = JSON.parse(row.result_inline) as unknown; } catch { throw new Error("a legacy Conductor invocation has unreadable inline JSON"); }
    if (canonicalJson(result) !== row.result_inline || sha256(row.result_inline) !== row.result_sha256 || Buffer.byteLength(row.result_inline) !== row.result_size) throw new Error("a legacy Conductor invocation has an invalid inline result receipt");
    const projection = hostedProjection(result);
    if (projection === undefined) continue;
    const receipt = canonicalJson({ schema: "ConductorHostedProjectionReceiptV1", version: 1, scope: address.scope, operation: address.operation, queryDigest: row.input_digest, contentDigest: projection.contentDigest, stableProjection: projection.stableProjection });
    if (receipt === undefined) throw new Error("connectd could not encode a legacy hosted projection receipt");
    if (update.run(receipt, sha256(receipt), Buffer.byteLength(receipt), row.invocation_id, row.result_inline).changes !== 1) throw new Error("connectd could not atomically replace a legacy hosted projection");
  }
};

// Existing Conductor rows may have retained a federated catalogue page.
// v61 has no schema DDL; its transaction replaces only those remote facts
// with the same bounded receipt used by the current invocation owner.
export const migrationV61: MigrationStep = { version: 61, statements: [], after: normalizeLegacyConductorHostedProjections };
