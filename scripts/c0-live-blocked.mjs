const errorDetail = (error) => error instanceof Error ? error.message : String(error);

export const finalizeBlockedProof = async ({ detail, evidence, recordFailure, writeProof, validate, publish, report = console.error, setExitCode = (code) => { process.exitCode = code; } }) => {
  report(`C0-LIVE blocked: ${detail}`);
  try {
    evidence.push(recordFailure());
    writeProof(evidence);
    await validate();
    publish();
    setExitCode(2);
    return "blocked";
  } catch (error) {
    report(`C0-LIVE blocked handler internal error: ${errorDetail(error)}`);
    setExitCode(1);
    return "internal-error";
  }
};
