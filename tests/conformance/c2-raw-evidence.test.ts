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
});
