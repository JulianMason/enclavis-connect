import type { DatabaseSync } from "node:sqlite";
import type { WireValue } from "../agents/wire-value.js";
import { isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";

export type ProductStateV1 = Readonly<{
  readonly view?: string;
  readonly subview?: string;
  readonly selectedResource?: string;
  readonly search?: string;
  readonly filter?: string;
  readonly sort?: string;
  readonly expanded?: readonly string[];
  readonly readingAnchor?: number;
  readonly draft?: string;
}>;
export type ProductStateSnapshotV1 = { readonly schema: "ProductStateSnapshotV1"; readonly authorityId: string; readonly generation: number; readonly state: ProductStateV1 };
const authorityPattern = /^[A-Za-z0-9_-]{1,128}$/;
const forbidden = /(?:secret|token|password|passwd|api[_-]?key|credential|authorization|cookie|clipboard|upload|pan|cvv)/i;
export class ProductStateValidationError extends Error { readonly code = "invalid_control_input" as const; }
export class ProductStateConflictError extends Error { readonly code = "product_state_conflict" as const; constructor() { super("product state generation conflict; retry"); } }
const isText = (value: WireValue | undefined): value is string => isWireText(value) && value.length <= 4096 && !forbidden.test(value);
const isState = (value: WireValue | undefined): value is ProductStateV1 => {
  if (!isWireObject(value)) return false;
  const candidate = value;
  if (Object.keys(candidate).some((key) => !["view", "subview", "selectedResource", "search", "filter", "sort", "expanded", "readingAnchor", "draft"].includes(key))) return false;
  if (candidate.view !== undefined && !isText(candidate.view)) return false;
  if (candidate.subview !== undefined && !isText(candidate.subview)) return false;
  if (candidate.selectedResource !== undefined && !isText(candidate.selectedResource)) return false;
  if (candidate.search !== undefined && !isText(candidate.search)) return false;
  if (candidate.filter !== undefined && !isText(candidate.filter)) return false;
  if (candidate.sort !== undefined && !isText(candidate.sort)) return false;
  if (candidate.draft !== undefined && !isText(candidate.draft)) return false;
  if (candidate.expanded !== undefined && (!Array.isArray(candidate.expanded) || candidate.expanded.length > 256 || !candidate.expanded.every(isText))) return false;
  return candidate.readingAnchor === undefined || (Number.isSafeInteger(candidate.readingAnchor) && Number(candidate.readingAnchor) >= 0);
};
const validateState = (value: WireValue | undefined): ProductStateV1 => {
  if (!isState(value)) throw new ProductStateValidationError("product state has an invalid shape");
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > 262144) throw new ProductStateValidationError("product state is too large");
  if (value.expanded === undefined) return Object.freeze({ ...value });
  return Object.freeze({ ...value, expanded: Object.freeze([...value.expanded]) });
};
export const parseProductState = (value: WireValue | undefined): ProductStateV1 | undefined => {
  try { return isState(value) ? validateState(value) : undefined; } catch { return undefined; }
};
const validAuthority = (value: string | undefined): string => {
  const authority = value ?? "local";
  if (!authorityPattern.test(authority)) throw new ProductStateValidationError("invalid product state authority");
  return authority;
};
const storageRow = (value: WireValue | undefined): { readonly generation: number; readonly stateJson: string } | undefined => {
  if (value === undefined) return undefined;
  if (!isWireObject(value)) throw new Error("invalid product state row");
  const row = value;
  if (!Number.isSafeInteger(row.generation) || Number(row.generation) < 0 || !isWireText(row.state_json)) throw new Error("invalid product state row");
  return { generation: Number(row.generation), stateJson: row.state_json };
};
export interface ProductState {
  get(authorityId?: string): ProductStateSnapshotV1;
  patch(state: ProductStateV1, authorityId?: string, expectedGeneration?: number): ProductStateSnapshotV1;
  clear(authorityId?: string, expectedGeneration?: number): ProductStateSnapshotV1;
}
export const createProductState = (database: DatabaseSync): ProductState => {
  const get = (authorityId: string): ProductStateSnapshotV1 => {
    const row = storageRow(parseWireValue(database.prepare("SELECT generation, state_json FROM product_state_generations WHERE authority_id = ? ORDER BY generation DESC LIMIT 1").get(authorityId)));
    if (row === undefined) return { schema: "ProductStateSnapshotV1", authorityId, generation: 0, state: {} };
    let decoded: WireValue | undefined;
    try { decoded = parseWireValue(JSON.parse(row.stateJson)); } catch { throw new Error("invalid product state row"); }
    return { schema: "ProductStateSnapshotV1", authorityId, generation: row.generation, state: validateState(decoded) };
  };
  const write = (state: ProductStateV1, authorityId: string, expectedGeneration?: number): ProductStateSnapshotV1 => {
    const clean = validateState(state);
    database.exec("BEGIN IMMEDIATE");
    try {
      const current = get(authorityId);
      if (expectedGeneration !== undefined && (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== current.generation)) throw new ProductStateConflictError();
      const generation = current.generation + 1;
      database.prepare("INSERT INTO product_state_generations (authority_id, generation, state_json, created_at) VALUES (?, ?, ?, ?)").run(authorityId, generation, JSON.stringify(clean), new Date().toISOString());
      database.exec("COMMIT");
      return { schema: "ProductStateSnapshotV1", authorityId, generation, state: clean };
    } catch (error) { database.exec("ROLLBACK"); throw error; }
  };
  return { get: (authority) => get(validAuthority(authority)), patch: (state, authority, expected) => write(state, validAuthority(authority), expected), clear: (authority, expected) => write({}, validAuthority(authority), expected) };
};
