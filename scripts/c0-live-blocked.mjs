const errorDetail = (error) => error instanceof Error ? error.message : String(error);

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
