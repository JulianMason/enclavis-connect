import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { emptyProductProjection } from "../../packages/connect/src/contracts/empty.js";
import type { ResourceAddressV1 } from "../../packages/connect/src/contracts/types.js";

const root = new URL("../..", import.meta.url).pathname;

describe("C0 public contracts", () => {
  it("round-trips the canonical empty projection fixture byte-for-byte", () => {
    const fixture = readFileSync(join(root, "fixtures/contracts/empty-product-projection.v1.json"), "utf8");
    expect(`${JSON.stringify(emptyProductProjection(), null, 2)}\n`).toBe(fixture);
  });

  it("keeps resource identity authority-qualified", () => {
    const address: ResourceAddressV1 = JSON.parse(readFileSync(join(root, "fixtures/contracts/resource-address.v1.json"), "utf8"));
    expect(address.authorityId).toBe("local");
    expect(address.connectionGeneration).toBe(7);
    expect(address.operationKey).toBe("search");
  });

  it("does not expose an internal export path", () => {
    const packageJson = JSON.parse(readFileSync(join(root, "packages/connect/package.json"), "utf8"));
    expect(Object.keys(packageJson.exports).some((key: string) => key.includes("internal"))).toBe(false);
  });
});
