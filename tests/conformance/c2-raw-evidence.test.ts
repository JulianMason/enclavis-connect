import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { openC2RawEvidence } from "../../scripts/c2-raw-evidence.mjs";

const sha = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");

describe("C2 raw evidence recorder", () => {
  it("seals independent raw transcript and witness files without claiming C2-LIVE", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-evidence-"));
    try {
      const evidence = openC2RawEvidence({ root, producer: "test" });
      evidence.record({ leg: "protocol_inventory", source: "desktop", command: "Desktop approved OpenAPI", stdout: { source: "public-openapi", operations: 1 } });
      const result = evidence.finish({ runnerStatus: "pass", summary: { attached_agents: ["Pi"] } });
      const manifest = JSON.parse(readFileSync(join(result.path, "manifest.json"), "utf8"));
      expect(manifest.schema).toBe("C2PartialRawEvidenceV1");
      expect(manifest.claim).toContain("does not establish C2-LIVE");
      expect(manifest.witness_paths).toHaveLength(1);
      for (const entry of manifest.evidence_files) expect(sha(readFileSync(join(result.path, entry.path))).toString()).toBe(entry.sha256);
      expect(result.manifest_sha256).toBe(sha(readFileSync(join(result.path, "manifest.json"))));
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("binds independently recorded packaged journeys to one caller-owned C2 run identity", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-shared-evidence-"));
    try {
      const runId = "c2-live-proof-run";
      const desktop = openC2RawEvidence({ root, producer: "desktop-journey", runId, segment: "desktop" });
      const upstream = openC2RawEvidence({ root, producer: "upstream-journey", runId, segment: "upstream" });
      const desktopWitness = desktop.record({ leg: "oauth_lifecycle", source: "desktop", command: "Desktop completed browser authorization", stdout: { authorized: true } });
      const upstreamWitness = upstream.record({ leg: "oauth_lifecycle", source: "upstream", command: "Provider completed token refresh", stdout: { refreshed: true } });
      const desktopResult = desktop.finish({ runnerStatus: "pass", summary: { browser: "Chrome CDP" } });
      const upstreamResult = upstream.finish({ runnerStatus: "pass", summary: { provider: "test" } });

      expect(desktopResult.run_id).toBe(runId);
      expect(upstreamResult.run_id).toBe(runId);
      expect(desktopWitness).toBe("evidence/desktop/000-oauth_lifecycle-witness.json");
      expect(upstreamWitness).toBe("evidence/upstream/000-oauth_lifecycle-witness.json");
      const desktopManifest = JSON.parse(readFileSync(join(desktopResult.path, "partial/desktop.manifest.json"), "utf8"));
      const upstreamManifest = JSON.parse(readFileSync(join(upstreamResult.path, "partial/upstream.manifest.json"), "utf8"));
      expect(desktopManifest.run_id).toBe(runId);
      expect(upstreamManifest.run_id).toBe(runId);
      expect(desktopManifest.witness_paths).toEqual([desktopWitness]);
      expect(upstreamManifest.witness_paths).toEqual([upstreamWitness]);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("projects raw observations to typed proof fields before writing", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-evidence-boundary-"));
    try {
      const evidence = openC2RawEvidence({ root, producer: "test" });
      evidence.record({ leg: "oauth_lifecycle", source: "upstream", command: "provider https://secret.invalid", stdout: { provider_profile: "google-oauth-v2", authorized: true, refresh_operations: 2, reason: "secret", source: "https://secret.invalid", provider: "https://secret.invalid", agent: "https://secret.invalid", name: "https://secret.invalid", status: "https://secret.invalid", action: "https://secret.invalid", transcript: "secret transcript", token_sha256: "a".repeat(64) }, stderr: "secret stderr" });
      const result = evidence.finish({ runnerStatus: "pass", summary: { authorized: true, reason: "secret" } });
      const rawPath = join(result.path, "raw/000-oauth_lifecycle.json");
      const raw = JSON.parse(readFileSync(rawPath, "utf8"));
      expect(raw.command).toBe("record-oauth_lifecycle");
      expect(raw.stderr).toBe("");
      expect(raw.stdout).toBe(JSON.stringify({ provider_profile: "google-oauth-v2", authorized: true, refresh_operations: 2, token_sha256: "a".repeat(64) }));
      expect(JSON.stringify(raw)).not.toContain("secret");
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it("fails closed when the witness budget is exhausted", () => {
    const root = mkdtempSync(join(tmpdir(), "enclavis-c2-evidence-budget-"));
    try {
      const evidence = openC2RawEvidence({ root, producer: "test" });
      for (let index = 0; index < 128; index += 1) evidence.record({ leg: "agent_attach", source: "agent", command: "bounded", stdout: { observed: true } });
      expect(() => evidence.record({ leg: "agent_attach", source: "agent", command: "overflow", stdout: { observed: true } })).toThrow(/budget/);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
