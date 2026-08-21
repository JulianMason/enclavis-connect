import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

describe("the C2 large catalogue source set", () => {
  it("pins a digest-addressed real source whose complete operation set exceeds the C2 threshold", () => {
    const sourceSet = JSON.parse(readFileSync("docs/source/c2-large-catalogue-sources.json", "utf8"));
    expect(sourceSet.schema).toBe("C2LargeCatalogueSourceSetV1");
    expect(sourceSet.sources).toHaveLength(1);
    const source = sourceSet.sources[0];
    expect(source.source).toContain(`/${source.commit}/`);
    expect(source.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(source.source_sha256).toMatch(/^[0-9a-f]{64}$/);
    expect(source.operation_key_digest).toMatch(/^[0-9a-f]{64}$/);
    expect(source.operation_count).toBeGreaterThanOrEqual(3_300);
    expect(source.operation_count).toBe(17_531);
  });
});
