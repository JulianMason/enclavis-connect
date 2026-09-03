import type { DatabaseSync } from "node:sqlite";
import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireBoolean, isWireNumber, isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";

export type ProductStateV1 = Readonly<{
  readonly view?: ProductStateViewV1;
  readonly subview?: string;
  readonly selectedResource?: string;
  readonly search?: string;
  readonly filter?: string;
  readonly sort?: string;
  readonly expanded?: readonly string[];
  readonly readingAnchor?: number;
  readonly draft?: ProductStateDraftV1;
}>;
export type ProductStateViewV1 = "model" | "tool" | "packages" | "mcp-app" | "agents" | "workbench" | "toolkits";
export type ProductStateDraftV1 = Readonly<{ schema: "ProductStateDraftV1"; version: 1; actionId: string; fields: Readonly<Record<string, WireValue>> }>;
export type ProductStateDraftPolicyV1 = Readonly<{ actionId: string; version: 1; classification: "safe" | "memory_only" | "credential_reference" | "forbidden"; fields: readonly string[]; credentialReferences?: readonly string[] }>;
export type ProductStateDraftPolicyResolverV1 = (actionId: string) => ProductStateDraftPolicyV1 | undefined;
export type ProductStateDraftDiagnosticV1 = Readonly<{ code: string; message: string }>;
export type ProductStateDraftPrerequisiteV1 = Readonly<{ owner: string; status: "ready" | "empty" | "degraded" | "unavailable" | "not_found" | "not_evaluated"; reason?: string }>;
export type ProductStateDraftValidationV1 = Readonly<{ diagnostics: readonly ProductStateDraftDiagnosticV1[]; prerequisites: readonly ProductStateDraftPrerequisiteV1[] }>;
export type ProductStateDraftValidatorV1 = (actionId: string, fields: Readonly<Record<string, WireValue>>) => Promise<ProductStateDraftValidationV1>;
type ProductStateDraftRestoreV1 = Readonly<{ schema: "ProductStateDraftRestoreV1"; actionId?: string; status: "reentry_required"; diagnostics: readonly ProductStateDraftDiagnosticV1[]; prerequisites: readonly ProductStateDraftPrerequisiteV1[] }>;
export type ProductStateSnapshotV1 = { readonly schema: "ProductStateSnapshotV1"; readonly authorityId: string; readonly generation: number; readonly state: ProductStateV1; readonly draftRestore?: ProductStateDraftRestoreV1 };
const authorityPattern = /^[A-Za-z0-9_-]{1,128}$/;
const forbidden = /(?:secret|token|password|passwd|api[_-]?key|credential|authorization|cookie|clipboard|upload|pan|cvv)/i;
const isView = (value: WireValue | undefined): value is ProductStateViewV1 => value === "model" || value === "tool" || value === "packages" || value === "mcp-app" || value === "agents" || value === "workbench" || value === "toolkits";
export class ProductStateValidationError extends Error { readonly code = "invalid_control_input" as const; }
export class ProductStateConflictError extends Error { readonly code = "product_state_conflict" as const; constructor() { super("product state generation conflict; retry"); } }
const isText = (value: WireValue | undefined): value is string => isWireText(value) && value.length <= 4096 && !forbidden.test(value);
const isPersistable = (value: WireValue, depth = 0): boolean => {
  if (depth > 8) return false;
  if (isWireText(value)) return isText(value);
  if (isWireNumber(value) || isWireBoolean(value) || value === null) return true;
  if (Array.isArray(value)) return value.length <= 256 && value.every((item) => isPersistable(item, depth + 1));
  return isWireObject(value) && Object.keys(value).length <= 128 && Object.entries(value).every(([key, item]) => /^[A-Za-z0-9_.-]{1,128}$/.test(key) && item !== undefined && !forbidden.test(key) && isPersistable(item, depth + 1));
};
const completeFields = (value: WireObject): Readonly<Record<string, WireValue>> | undefined => {
  const fields: Record<string, WireValue> = {};
  for (const key of Object.keys(value)) {
    const item = value[key];
    if (item === undefined) return undefined;
    fields[key] = item;
  }
  return fields;
};
const isState = (value: WireValue | undefined, policy?: ProductStateDraftPolicyV1): value is ProductStateV1 => {
  if (!isWireObject(value)) return false;
  const candidate = value;
  if (Object.keys(candidate).some((key) => !["view", "subview", "selectedResource", "search", "filter", "sort", "expanded", "readingAnchor", "draft"].includes(key))) return false;
  if (candidate.view !== undefined && !isView(candidate.view)) return false;
  if (candidate.subview !== undefined && !isText(candidate.subview)) return false;
  if (candidate.selectedResource !== undefined && !isText(candidate.selectedResource)) return false;
  if (candidate.search !== undefined && !isText(candidate.search)) return false;
  if (candidate.filter !== undefined && !isText(candidate.filter)) return false;
  if (candidate.sort !== undefined && !isText(candidate.sort)) return false;
  if (candidate.draft !== undefined) {
    const draft = candidate.draft;
    if (policy === undefined || (policy.classification !== "safe" && policy.classification !== "credential_reference") || !isWireObject(draft) || draft.schema !== "ProductStateDraftV1" || draft.version !== 1 || draft.actionId !== policy.actionId || !isWireObject(draft.fields)) return false;
    if (Object.entries(draft.fields).some(([key, value]) => !policy.fields.includes(key) || forbidden.test(key) || value === undefined || !isPersistable(value))) return false;
    if (policy.classification === "credential_reference" && Object.values(draft.fields).some((value) => !isText(value))) return false;
    if (policy.classification === "credential_reference" && Object.keys(draft.fields).some((key) => !policy.credentialReferences?.includes(key))) return false;
  }
  if (candidate.expanded !== undefined && (!Array.isArray(candidate.expanded) || candidate.expanded.length > 256 || !candidate.expanded.every(isText))) return false;
  return candidate.readingAnchor === undefined || (Number.isSafeInteger(candidate.readingAnchor) && Number(candidate.readingAnchor) >= 0);
};
const validateState = (value: WireValue | undefined, policy?: ProductStateDraftPolicyV1): ProductStateV1 => {
  if (!isState(value, policy)) throw new ProductStateValidationError("product state has an invalid shape");
  const encoded = JSON.stringify(value);
  if (encoded === undefined || Buffer.byteLength(encoded) > 262144) throw new ProductStateValidationError("product state is too large");
  if (value.expanded === undefined) return Object.freeze({ ...value });
  return Object.freeze({ ...value, expanded: Object.freeze([...value.expanded]) });
};
export const parseProductState = (value: WireValue | undefined, policy?: ProductStateDraftPolicyV1): ProductStateV1 | undefined => {
  try { return isState(value, policy) ? validateState(value, policy) : undefined; } catch { return undefined; }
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
  get(authorityId?: string, resolveDraftPolicy?: ProductStateDraftPolicyResolverV1, validateDraft?: ProductStateDraftValidatorV1): Promise<ProductStateSnapshotV1>;
  patch(state: ProductStateV1, authorityId?: string, expectedGeneration?: number, draftPolicy?: ProductStateDraftPolicyV1): Promise<ProductStateSnapshotV1>;
  clear(authorityId?: string, expectedGeneration?: number): Promise<ProductStateSnapshotV1>;
}
export const createProductState = (database: DatabaseSync): ProductState => {
  const get = async (authorityId: string, resolveDraftPolicy?: ProductStateDraftPolicyResolverV1, validateDraft?: ProductStateDraftValidatorV1): Promise<ProductStateSnapshotV1> => {
    const row = storageRow(parseWireValue(database.prepare("SELECT generation, state_json FROM product_state_generations WHERE authority_id = ? ORDER BY generation DESC LIMIT 1").get(authorityId)));
    if (row === undefined) return { schema: "ProductStateSnapshotV1", authorityId, generation: 0, state: {} };
    let decoded: WireValue | undefined;
    try { decoded = parseWireValue(JSON.parse(row.stateJson)); } catch { throw new Error("invalid product state row"); }
    const draft = isWireObject(decoded) ? decoded.draft : undefined;
    const draftObject = isWireObject(draft) ? draft : undefined;
    const policy = draftObject !== undefined && isWireText(draftObject.actionId) ? resolveDraftPolicy?.(draftObject.actionId) : undefined;
    const actionId = draftObject !== undefined && isWireText(draftObject.actionId) ? draftObject.actionId : undefined;
    const restore = async (): Promise<ProductStateSnapshotV1> => {
      const state = isWireObject(decoded) ? { ...decoded } : {};
      delete state.draft;
      const fields = draftObject !== undefined && isWireObject(draftObject.fields) ? completeFields(draftObject.fields) : undefined;
      const validation: ProductStateDraftValidationV1 = actionId !== undefined && fields !== undefined && validateDraft !== undefined
        ? await validateDraft(actionId, fields)
        : { diagnostics: [{ code: "draft_validation_unavailable", message: "The saved draft must be re-entered" }], prerequisites: [{ owner: actionId ?? "ProductState", status: "unavailable", reason: "draft_validation_unavailable" }] };
      return { schema: "ProductStateSnapshotV1", authorityId, generation: row.generation, state: validateState(state), draftRestore: { schema: "ProductStateDraftRestoreV1", actionId, status: "reentry_required", ...validation } };
    };
    if (draft === undefined || policy === undefined || (policy.classification !== "safe" && policy.classification !== "credential_reference")) return draft === undefined ? { schema: "ProductStateSnapshotV1", authorityId, generation: row.generation, state: validateState(decoded) } : restore();
    try {
      const fields = draftObject !== undefined && isWireObject(draftObject.fields) ? completeFields(draftObject.fields) : undefined;
      if (validateDraft === undefined || actionId === undefined || fields === undefined) return restore();
      const validation = await validateDraft(actionId, fields);
      if (validation.diagnostics.length > 0) return restore();
      return { schema: "ProductStateSnapshotV1", authorityId, generation: row.generation, state: validateState(decoded, policy) };
    } catch {
      return restore();
    }
  };
  const write = async (state: ProductStateV1, authorityId: string, expectedGeneration?: number, draftPolicy?: ProductStateDraftPolicyV1): Promise<ProductStateSnapshotV1> => {
    const clean = validateState(state, draftPolicy);
    const current = await get(authorityId, draftPolicy === undefined ? undefined : (id) => id === draftPolicy.actionId ? draftPolicy : undefined);
    database.exec("BEGIN IMMEDIATE");
    try {
      if (expectedGeneration !== undefined && (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== current.generation)) throw new ProductStateConflictError();
      const generation = current.generation + 1;
      database.prepare("INSERT INTO product_state_generations (authority_id, generation, state_json, created_at) VALUES (?, ?, ?, ?)").run(authorityId, generation, JSON.stringify(clean), new Date().toISOString());
      database.exec("COMMIT");
      return { schema: "ProductStateSnapshotV1", authorityId, generation, state: clean };
    } catch (error) { database.exec("ROLLBACK"); throw error; }
  };
  return { get: (authority, resolve, validate) => get(validAuthority(authority), resolve, validate), patch: (state, authority, expected, policy) => write(state, validAuthority(authority), expected, policy), clear: (authority, expected) => write({}, validAuthority(authority), expected) };
};
