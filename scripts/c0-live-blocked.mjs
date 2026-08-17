import { redactText } from "./idle-resource-measure.mjs";

const errorDetail = (error) => error instanceof Error ? error.message : String(error);
const MAX_SERIALIZED_ARRAY_ENTRIES = 64;
const MAX_MEMBERSHIP_PID_ARRAY_ENTRIES = 256;
const MAX_SERIALIZED_OBJECT_ENTRIES = 64;
const MAX_SERIALIZED_VALUE_DEPTH = 6;
const MEMBERSHIP_PID_ARRAY_FIELDS = new Set(["global_before", "global_after", "owned_webkit_services", "tauri_descendant_pids", "foreign_webkit_pids"]);

const boundedRedactedValue = (value, state, depth = 0, fieldName) => {
  if (typeof value === "string") return redactText(value);
  if (typeof value === "number") return Number.isFinite(value) ? value : null;
  if (typeof value === "boolean" || value === null) return value;
  if (value === undefined) return null;
  if (typeof value !== "object") return redactText(`[${typeof value}]`);
  if (depth >= MAX_SERIALIZED_VALUE_DEPTH) return redactText("[nested value capped]");
  if (state.seen.has(value)) return redactText("[circular value capped]");
  state.seen.add(value);
  let result;
  if (Array.isArray(value)) {
    const limit = state.membership && MEMBERSHIP_PID_ARRAY_FIELDS.has(fieldName) ? MAX_MEMBERSHIP_PID_ARRAY_ENTRIES : MAX_SERIALIZED_ARRAY_ENTRIES;
    if (value.length > limit) state.cappedFields.add(fieldName ?? "array");
    result = value.slice(0, limit).map((entry) => boundedRedactedValue(entry, state, depth + 1, fieldName));
  } else {
    const entries = Object.entries(value);
    if (entries.length > MAX_SERIALIZED_OBJECT_ENTRIES) state.cappedFields.add(fieldName ?? "object");
    result = Object.fromEntries(entries.slice(0, MAX_SERIALIZED_OBJECT_ENTRIES).map(([key, entry]) => [redactText(key), boundedRedactedValue(entry, state, depth + 1, key)]));
  }
  state.seen.delete(value);
  return result;
};

const boundedRedactedObject = (value, membership = false) => {
  const state = { membership, seen: new WeakSet(), cappedFields: new Set() };
  const result = boundedRedactedValue(value, state);
  if (membership && result && typeof result === "object" && !Array.isArray(result) && state.cappedFields.size) {
    result.membership_capped = true;
    result.membership_capped_fields = [...state.cappedFields].map(redactText);
    result.membership_pid_array_limit = MAX_MEMBERSHIP_PID_ARRAY_ENTRIES;
  }
  return result;
};

export const serializeLiveFailure = (error) => {
  const chain = [];
  const seen = new Set();
  let current = error;
  let lastObservedState;
  let lastObservedPid;
  while (current && chain.length < 8 && typeof current === "object" && !seen.has(current)) {
    seen.add(current);
    if (lastObservedState === undefined && current.last_observed_state !== undefined) lastObservedState = current.last_observed_state;
    if (lastObservedPid === undefined && current.last_observed_pid !== undefined) lastObservedPid = current.last_observed_pid;
    const entry = { name: typeof current.name === "string" ? current.name : "Error", message: typeof current.message === "string" ? current.message : String(current) };
    if (typeof current.code === "string" || typeof current.code === "number") entry.code = current.code;
    if (Number.isInteger(current.pid)) entry.pid = current.pid;
    if (typeof current.role === "string") entry.role = current.role;
    if (typeof current.condition === "string") entry.condition = current.condition;
    if (typeof current.resolver === "string") entry.resolver = current.resolver;
    if (typeof current.required === "boolean") entry.required = current.required;
    if (current.diagnostic && typeof current.diagnostic === "object") entry.diagnostic = current.diagnostic;
    if (current.details !== null && typeof current.details === "object") entry.details = boundedRedactedObject(current.details);
    if (current.membership !== null && typeof current.membership === "object") entry.membership = boundedRedactedObject(current.membership, true);
    chain.push(entry);
    current = current.cause;
  }
  const result = { chain };
  if (lastObservedState !== undefined) result.last_observed_state = lastObservedState;
  if (lastObservedPid !== undefined) result.last_observed_pid = lastObservedPid;
  return result;
};

export class C0LiveError extends Error {
  constructor(verdict, message, options) { super(message, options); this.verdict = verdict; }
}
export const blockedLiveError = (message, options) => new C0LiveError("blocked", message, options);
export const failedLiveError = (message, options) => new C0LiveError("fail", message, options);

export const finalizeBlockedProof = async ({ detail, verdict = "blocked", evidence, recordFailure, writeProof, validate, publish, report = console.error, setExitCode = (code) => { process.exitCode = code; } }) => {
  report(`C0-LIVE ${verdict}: ${detail}`);
  try {
    evidence.push(recordFailure());
    writeProof(evidence);
    await validate();
    publish();
    setExitCode(verdict === "blocked" ? 2 : 1);
    return verdict;
  } catch (error) {
    report(`C0-LIVE ${verdict} handler internal error: ${errorDetail(error)}`);
    setExitCode(1);
    return "internal-error";
  }
};
