import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { isAbsolute, join, relative, resolve } from "node:path";

const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const timestamp = () => new Date().toISOString();
const assert = (condition, message) => { if (!condition) throw new Error(message); };

/**
 * Records sealed, run-bound observations for one C2 smoke journey.  It is
 * intentionally a partial-evidence format: producing it never asserts that
 * the complete C2-LIVE acceptance journey has passed.
 */
export const openC2RawEvidence = ({ root, producer = "c2-protocol-integration-smoke" }) => {
  assert(typeof root === "string" && isAbsolute(root), "C2 evidence root must be an absolute path");
  const evidenceRoot = resolve(root);
  mkdirSync(evidenceRoot, { recursive: true, mode: 0o700 });
  assert(lstatSync(evidenceRoot).isDirectory() && !lstatSync(evidenceRoot).isSymbolicLink(), "C2 evidence root must be a real directory");
  const runId = `c2-protocol-${randomUUID()}`;
  const runRoot = join(evidenceRoot, runId);
  assert(relative(evidenceRoot, runRoot) !== "" && !relative(evidenceRoot, runRoot).startsWith(".."), "C2 evidence run escapes its root");
  mkdirSync(join(runRoot, "raw"), { recursive: true, mode: 0o700 });
  mkdirSync(join(runRoot, "evidence"), { recursive: true, mode: 0o700 });

  const startedAt = timestamp();
  const entries = [];
  const witnesses = [];
  let sequence = 0;
  let completed = false;
  const write = (path, value) => {
    const text = `${JSON.stringify(value, null, 2)}\n`;
    const absolute = join(runRoot, path);
    assert(relative(runRoot, absolute) !== "" && !relative(runRoot, absolute).startsWith(".."), "C2 evidence file escapes its run");
    writeFileSync(absolute, text, { mode: 0o600, flag: "wx" });
    entries.push({ path, sha256: sha256(text) });
    return { path, text };
  };

  const record = ({ leg, source, command, stdout, stderr = "", exitCode = 0 }) => {
    assert(!completed, "C2 evidence is already finalized");
    assert(typeof leg === "string" && leg.length > 0, "C2 evidence needs a leg");
    assert(["desktop", "agent", "upstream", "system"].includes(source), "C2 evidence has an invalid source");
    assert(typeof command === "string" && command.length > 0, "C2 evidence needs a command");
    assert(Number.isInteger(exitCode), "C2 evidence exit code is invalid");
    const ordinal = String(sequence).padStart(3, "0"); sequence += 1;
    const serializedStdout = JSON.stringify(stdout);
    assert(typeof serializedStdout === "string" && serializedStdout.length > 0, "C2 evidence transcript needs serializable stdout");
    const transcript = { schema: "C2RawTranscriptV1", producer, run_id: runId, recorded_at: timestamp(), command, exit_code: exitCode, stdout: serializedStdout, stderr };
    const raw = write(`raw/${ordinal}-${leg}.json`, transcript);
    const witness = { schema: "C2RawWitnessV1", leg, run_id: runId, source, observed_at: timestamp(), transcript_path: raw.path, transcript_sha256: sha256(raw.text) };
    const witnessFile = write(`evidence/${ordinal}-${leg}-witness.json`, witness);
    witnesses.push(witnessFile.path);
    return witnessFile.path;
  };

  const finish = ({ runnerStatus, summary }) => {
    assert(!completed, "C2 evidence is already finalized");
    assert(["pass", "fail"].includes(runnerStatus), "C2 evidence runner status is invalid");
    completed = true;
    const summaryFile = write("evidence/summary.json", { schema: "C2PartialJourneySummaryV1", run_id: runId, runner_status: runnerStatus, started_at: startedAt, finished_at: timestamp(), summary });
    const manifest = {
      schema: "C2PartialRawEvidenceV1",
      run_id: runId,
      producer,
      started_at: startedAt,
      finished_at: timestamp(),
      runner_status: runnerStatus,
      claim: "Partial C2 journey evidence only; it does not establish C2-LIVE acceptance.",
      witness_paths: witnesses,
      summary_path: summaryFile.path,
      evidence_files: entries,
    };
    writeFileSync(join(runRoot, "manifest.json"), `${JSON.stringify(manifest, null, 2)}\n`, { mode: 0o600, flag: "wx" });
    return { run_id: runId, path: runRoot, manifest_sha256: sha256(readFileSync(join(runRoot, "manifest.json"))) };
  };

  return { runId, record, finish };
};
