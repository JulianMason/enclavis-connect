import { describe, expect, it } from "vitest";
import { runConductor } from "../../packages/connect-sdk/src/conductor/index.js";

describe("Conductor catalogue contract", () => {
  it("executes the published bare catalogue.search program", async () => {
    const result = await runConductor({ code: `
      const found = await catalogue.search({ text: "country" });
      return found.address;
    ` }, { search: async () => ({ address: "country-tool" }), describe: async () => ({}), invoke: async () => ({}) });
    expect(result).toEqual({ status: "completed", value: "country-tool" });
  });
});
