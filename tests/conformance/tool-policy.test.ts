import { describe, expect, it } from "vitest";
import { policyForToolRecipe } from "../../packages/connect/src/internal/catalogue/tool-policy.js";

describe("tool approval policy", () => {
  it("allows only declared read methods and keeps unknown operations behind approval", () => {
    expect(policyForToolRecipe('{"method":"GET"}')).toBe("allow");
    expect(policyForToolRecipe('{"method":"head"}')).toBe("allow");
    expect(policyForToolRecipe('{"method":"POST"}')).toBe("require_approval");
    expect(policyForToolRecipe('{"schema":"McpDeliveryV1"}')).toBe("require_approval");
    expect(policyForToolRecipe(undefined)).toBe("require_approval");
  });
});
