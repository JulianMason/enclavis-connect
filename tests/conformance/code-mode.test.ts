import { describe, expect, it } from "vitest";
import { runCodeMode } from "../../packages/connect/src/internal/catalogue/code-mode.js";

describe("bounded QuickJS code mode", () => {
  it("exposes only deterministic catalogue callbacks", async () => {
    const calls: Array<{ readonly operation: string; readonly input: unknown }> = [];
    const result = await runCodeMode({ code: `
      const found = await catalogue.search({ text: "country" });
      const described = await catalogue.describe({ address: found.address });
      const invoked = await catalogue.invoke({ address: described.address, input: { code: "GB" } });
      return { value: invoked.value, forbidden: [typeof fetch, typeof process, typeof require, typeof Date, typeof Math.random] };
    ` }, {
      search: async (input) => { calls.push({ operation: "search", input }); return { address: "country-tool" }; },
      describe: async (input) => { calls.push({ operation: "describe", input }); return { address: "country-tool" }; },
      invoke: async (input) => { calls.push({ operation: "invoke", input }); return { value: "United Kingdom" }; },
    });
    expect(result).toEqual({ status: "completed", value: { value: "United Kingdom", forbidden: ["undefined", "undefined", "undefined", "undefined", "undefined"] } });
    expect(calls.map((call) => call.operation)).toEqual(["search", "describe", "invoke"]);
  });

  it("preempts a synchronous loop within the declared budget", async () => {
    await expect(runCodeMode({ code: "for (;;) {}", budgetMs: 100 }, { search: async () => ({}), describe: async () => ({}), invoke: async () => ({}) })).resolves.toMatchObject({ status: "failed" });
  });
});
