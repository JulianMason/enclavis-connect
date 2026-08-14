import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("source-generated Executor manifest", () => {
  it("contains the exact pinned 86-record baseline and no C0-shipped capability", () => {
    const manifest = JSON.parse(readFileSync("fixtures/executor/ExecutorCapabilityManifestV1.json", "utf8"));
    expect(manifest.entries).toHaveLength(86);
    expect(manifest.entries.every((entry: { shipped_reachable: boolean; disposition: string }) => !entry.shipped_reachable && entry.disposition === "blocking_gap")).toBe(true);
    const { manifest_digest: _digest, ...base } = manifest;
    expect(createHash("sha256").update(JSON.stringify(base)).digest("hex")).toBe(manifest.manifest_digest);
  });
});
