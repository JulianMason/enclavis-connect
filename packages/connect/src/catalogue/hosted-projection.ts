import { createHash } from "node:crypto";
import { canonicalJson } from "../internal/canonical-json.js";

/* What a code mode program saw of the summaries the hosted Enclavis catalogue returned, kept apart from the rest so a replay can prove it saw the same thing. */
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const asRecord = (value: unknown): Readonly<Record<string, unknown>> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Readonly<Record<string, unknown>> : undefined;
export interface ConductorHostedProjectionReceiptV1 {
  readonly schema: "ConductorHostedProjectionReceiptV1";
  readonly version: 1;
  readonly scope: "callback" | "program";
  readonly operation: "search" | "describe" | "run";
  readonly queryDigest: string;
  readonly contentDigest: string;
  readonly stableProjection: unknown;
}
export interface HostedProjectionV1 { readonly stableProjection: unknown; readonly stableCanonical: string; readonly contentDigest: string; }

/** Resource summaries have no schema tag, so recognise their full address-bearing shape. */
const isHostedSummary = (value: unknown): boolean => {
  const record = asRecord(value);
  if (record === undefined) return false;
  const address = asRecord(record.address);
  return typeof record.label === "string" && typeof record.description === "string" && address?.schema === "ResourceAddressV1" && address.authorityId === "enclavis";
};
const hasHostedSummaryPlaceholder = (value: unknown): boolean => {
  const pending: unknown[] = [value]; let remaining = 100_000;
  while (pending.length > 0 && remaining-- > 0) {
    const current = pending.pop();
    if (Array.isArray(current)) { pending.push(...current); continue; }
    const record = asRecord(current);
    if (record === undefined) continue;
    if (record.schema === "ConductorHostedSummaryPlaceholderV1" && Object.keys(record).length === 1) return true;
    pending.push(...Object.values(record));
  }
  return false;
};
export const hostedProjection = (canonical: string): HostedProjectionV1 | undefined => {
  let parsed: unknown;
  try { parsed = JSON.parse(canonical) as unknown; } catch { return undefined; }
  const hosted: unknown[] = [];
  let remaining = 100_000;
  const project = (value: unknown): unknown => {
    if (remaining-- <= 0) throw new Error("hosted projection exceeds the bounded canonical value limit");
    if (isHostedSummary(value)) { hosted.push(value); return { schema: "ConductorHostedSummaryPlaceholderV1" }; }
    if (Array.isArray(value)) return value.map(project);
    const record = asRecord(value);
    if (record === undefined) return value;
    const projected: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(record)) {
      if (record.schema === "SearchPageV1" && (key === "authorityRevision" || key === "nextCursor")) continue;
      projected[key] = project(item);
    }
    return projected;
  };
  let stableProjection: unknown;
  try { stableProjection = project(parsed); } catch { return undefined; }
  if (hosted.length === 0) return undefined;
  const stableCanonical = canonicalJson(stableProjection); const hostedCanonical = canonicalJson(hosted);
  return stableCanonical === undefined || hostedCanonical === undefined ? undefined : { stableProjection, stableCanonical, contentDigest: digest(hostedCanonical) };
};
export const hostedProjectionReceipt = (scope: ConductorHostedProjectionReceiptV1["scope"], operation: ConductorHostedProjectionReceiptV1["operation"], queryDigest: string, projection: HostedProjectionV1): string => {
  const receipt = canonicalJson({ schema: "ConductorHostedProjectionReceiptV1", version: 1, scope, operation, queryDigest, contentDigest: projection.contentDigest, stableProjection: projection.stableProjection });
  if (receipt === undefined) throw new Error("Connect could not encode a hosted projection receipt");
  return receipt;
};
export const parseHostedProjectionReceipt = (value: unknown): ConductorHostedProjectionReceiptV1 | undefined => {
  const record = asRecord(value); const keys = record === undefined ? [] : Object.keys(record).sort();
  if (keys.join(",") !== "contentDigest,operation,queryDigest,schema,scope,stableProjection,version" || record?.schema !== "ConductorHostedProjectionReceiptV1" || record.version !== 1 || (record.scope !== "callback" && record.scope !== "program") || (record.operation !== "search" && record.operation !== "describe" && record.operation !== "run") || typeof record.queryDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.queryDigest) || typeof record.contentDigest !== "string" || !/^[0-9a-f]{64}$/.test(record.contentDigest)) return undefined;
  const stableCanonical = canonicalJson(record.stableProjection);
  if (stableCanonical === undefined || !hasHostedSummaryPlaceholder(record.stableProjection) || hostedProjection(stableCanonical) !== undefined) return undefined;
  return { schema: "ConductorHostedProjectionReceiptV1", version: 1, scope: record.scope === "callback" ? "callback" : "program", operation: record.operation === "search" ? "search" : record.operation === "describe" ? "describe" : "run", queryDigest: record.queryDigest, contentDigest: record.contentDigest, stableProjection: record.stableProjection };
};
export const isHostedProjectionReceipt = (value: unknown): boolean => asRecord(value)?.schema === "ConductorHostedProjectionReceiptV1";
