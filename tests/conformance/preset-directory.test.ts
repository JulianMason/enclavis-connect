import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { executorPresetDirectory } from "../../apps/desktop/src/preset-directory.js";

describe("the packaged preset directory", () => {
  it("is exactly the attributed generated directory shipped to Desktop", () => {
    const source = JSON.parse(readFileSync("docs/source/executor-preset-directory.json", "utf8"));
    expect(executorPresetDirectory).toEqual(source);
    expect(executorPresetDirectory.records).toHaveLength(86);
    for (const record of executorPresetDirectory.records) {
      expect(record.attribution.repository).toBe(executorPresetDirectory.source_repository);
      expect(record.attribution.commit).toBe(executorPresetDirectory.source_commit);
      expect(record.attribution.license_path).toBe(executorPresetDirectory.source_license_path);
    }
    const { directory_digest: _digest, ...base } = executorPresetDirectory;
    expect(createHash("sha256").update(JSON.stringify(base)).digest("hex")).toBe(executorPresetDirectory.directory_digest);
  });
});
