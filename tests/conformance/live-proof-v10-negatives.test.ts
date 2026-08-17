import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { makeCurrentV10RichPass, readEvidence, resealEvidence, validateSelected, writeEvidenceJson } from "./live-proof-negatives.test";

describe("V10 public browser handoff negatives", () => {
  it("rejects a V10 npx handoff with missing redemption", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const npx = readEvidence(fixture, "npx-real-browser-open.json");
      delete npx.public_handoff.redemption;
      writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/npx-real-browser-open\.json schema invalid: \/public_handoff must have required property 'redemption'/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V10 npx handoff with false redemption", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const npx = readEvidence(fixture, "npx-real-browser-open.json");
      npx.public_handoff.redemption.redeemed = false;
      writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow("V10 npx public browser handoff: npx.public_handoff.redemption.redeemed observed=false expected=true");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects equal public and owned V10 ticket digests", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const npx = readEvidence(fixture, "npx-real-browser-open.json");
      npx.owned_render_observation.ticket_sha256 = npx.public_handoff.ticket_sha256;
      writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow("V10 browser process separation: npx.public_handoff.ticket_sha256 differs from npx.owned_render_observation.ticket_sha256 observed=false expected=true");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects truncated V10 transcript command forms", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const transcript = readEvidence(fixture, "public-transcript.json");
      transcript.command_forms = transcript.command_forms.slice(0, 2);
      writeEvidenceJson(fixture, "public-transcript.json", transcript);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/V7 transcript command forms: transcript\.command_forms observed=/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects an in-flight V10 browser request", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const browser = readEvidence(fixture, "public-browser.json");
      browser.browser_request_trace.inFlight = 3;
      writeEvidenceJson(fixture, "public-browser.json", browser);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow("V7 browser generation and terminal trace: browser.browser_request_trace.inFlight observed=3 expected=0");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects an aborted V10 browser request", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const browser = readEvidence(fixture, "public-browser.json");
      browser.browser_request_trace.requests[0].outcome = "aborted";
      browser.browser_request_trace.requests[0].http_status = 500;
      writeEvidenceJson(fixture, "public-browser.json", browser);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/V7 browser request terminal states: browser\.browser_request_trace\.requests\[0\]/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects V10 cleanup probe errors", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const cleanup = readEvidence(fixture, "cleanup.json");
      cleanup.status = "probe_error";
      writeEvidenceJson(fixture, "cleanup.json", cleanup);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow("V7 cleanup raw probes: cleanup.probe_errors observed=true expected=false");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a forged V10 browser foreground snapshot digest", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const browser = readEvidence(fixture, "public-browser.json");
      browser.foreground_status_snapshot_digest = "0".repeat(64);
      writeEvidenceJson(fixture, "public-browser.json", browser);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/V7 browser generation and terminal trace: browser\.foreground_status_snapshot_digest observed=/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V10 acceptance PID join mismatch", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const acceptance = readEvidence(fixture, "acceptance-observations.json");
      acceptance.process_executable_hashes.initial.daemon.pid = 999999;
      writeEvidenceJson(fixture, "acceptance-observations.json", acceptance);
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.acceptance_observations.process_executable_hashes.initial.daemon.pid = 999999;
      writeFileSync(manifestPath, `${JSON.stringify(manifest)}\n`);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/V7 process executable PID joins: initial\.daemon_pid_measured observed=/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a non-owned V10 render observer", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const npx = readEvidence(fixture, "npx-real-browser-open.json");
      npx.owned_render_observation.owned_child = false;
      writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/npx-real-browser-open\.json schema invalid: \/owned_render_observation\/owned_child must be equal to constant/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects V10 raw capability persistence", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const browser = readEvidence(fixture, "public-browser.json");
      browser.public_handoff.raw_capability_persisted = true;
      writeEvidenceJson(fixture, "public-browser.json", browser);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow(/public-browser\.json schema invalid: \/raw_capability_persisted must be equal to constant/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V10 suppression field", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const npx = readEvidence(fixture, "npx-real-browser-open.json");
      npx.default_browser_open_suppressed = true;
      writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow("npx-real-browser-open.json schema invalid:  must NOT have additional properties");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });

  it("rejects a V10 handoff with a missing ticket digest", () => {
    const fixture = makeCurrentV10RichPass();
    try {
      const npx = readEvidence(fixture, "npx-real-browser-open.json");
      delete npx.public_handoff.ticket_sha256;
      writeEvidenceJson(fixture, "npx-real-browser-open.json", npx);
      resealEvidence(fixture);
      expect(() => validateSelected(fixture)).toThrow("npx-real-browser-open.json schema invalid: /public_handoff must have required property 'ticket_sha256'");
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
});
