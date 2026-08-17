const errorDetail = (error) => error instanceof Error ? error.message : String(error);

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
