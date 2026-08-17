import { rmSync } from "node:fs";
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
