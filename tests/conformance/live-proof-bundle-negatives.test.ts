import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const root = new URL("../..", import.meta.url).pathname;
const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
process.env.ENCLAVIS_FIXTURE_IMPORT = "1";
const { makeBlocked, makeValidPassShape, validateBare, validateSelected } = await import("./live-proof.test");

const resealEvidence = (fixture: { bundle: string }, name: string) => {
  const manifestPath = join(fixture.bundle, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const path = `evidence/${name}`;
  const entry = manifest.evidence_files.find((candidate: { path: string }) => candidate.path === path);
  if (!entry) throw new Error(`fixture is missing ${path}`);
  entry.sha256 = sha(readFileSync(join(fixture.bundle, path)));
  writeFileSync(manifestPath, JSON.stringify(manifest));
};

describe("C0-LIVE bundle negative validation", () => {
  it("rejects a typed upgrade from blocked to pass", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.verdict = "pass";
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs, "--artifact-set", JSON.parse(readFileSync(join(fixture.bundle, "artifact_inventory.json"), "utf8")).artifact_set_sha256], { cwd: root, stdio: "pipe" })).toThrow(/manifest schema invalid: (?=[\s\S]*must have required property 'artifacts')/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects the ten-field handwritten pass", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      for (const key of ["evidence_files", "blockers", "executed_attempts", "unexecuted_requirements"]) delete manifest[key];
      manifest.verdict = "pass";
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/manifest schema invalid: (?=[\s\S]*must have required property 'evidence_files')/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects a wrong plan digest", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.plan_sha256 = sha("wrong plan");
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/current plan and source/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("does not apply current plan currency to an archive", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.plan_sha256 = sha("archived plan");
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => execFileSync(process.execPath, [join(root, "scripts/validate-live-proof.mjs"), fixture.docs], { cwd: root, stdio: "pipe" })).not.toThrow();
      expect(() => validateSelected(fixture)).toThrow(/current plan and source/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("reports compiled schema errors for the current bundle", () => {
    const fixture = makeBlocked();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      delete manifest.plan_sha256;
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/manifest schema invalid: .*required property 'plan_sha256'/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects duplicate keys in evidence instead of accepting the last value", () => {
    const fixture = makeValidPassShape();
    try {
      writeFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), '{"budget_pass":false,"budget_pass":true}\n');
      resealEvidence(fixture, "resource-measurement.json");
      expect(() => validateSelected(fixture)).toThrow(/evidence\/resource-measurement\.json: duplicate object key "budget_pass"/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it("rejects duplicate keys before a hidden host path can evade privacy scanning", () => {
    const fixture = makeValidPassShape();
    const privatePath = "/" + "Users/published-user/private-evidence";
    try {
      writeFileSync(join(fixture.bundle, "evidence/resource-measurement.json"), `{"schema":${JSON.stringify(privatePath)},"schema":"C0IdleResourceMeasurementV1"}\n`);
      resealEvidence(fixture, "resource-measurement.json");
      expect(() => validateSelected(fixture)).toThrow(/evidence\/resource-measurement\.json: duplicate object key "schema"/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
  it.each(["public-browser.json", "browser-security.json", "tauri-ui.json", "owner-snapshots.json", "public-transcript.json", "npx-real-browser-open.json", "resource-measurement.json", "lifecycle.json", "cleanup.json", "release.json"])("rejects a pass with omitted %s evidence", (name) => {
    const fixture = makeValidPassShape();
    try {
      const manifestPath = join(fixture.bundle, "manifest.json");
      const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
      manifest.evidence_files = manifest.evidence_files.filter((entry: { path: string }) => entry.path !== `evidence/${name}`);
      rmSync(join(fixture.bundle, `evidence/${name}`));
      writeFileSync(manifestPath, JSON.stringify(manifest));
      expect(() => validateSelected(fixture)).toThrow(/required evidence/);
    } finally { rmSync(fixture.temp, { recursive: true, force: true }); }
  });
});
