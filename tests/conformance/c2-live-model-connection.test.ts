import { describe, expect, it } from "vitest";

import { connectC2LiveModel } from "../../scripts/c2-live-model-connection.mjs";

describe("C2 live model connection", () => {
  it("accepts async status and waiter callbacks", async () => {
    await expect(connectC2LiveModel({
      observer: { cdp: {} },
      config: { auth: "unsupported" },
      status: async () => ({}),
      eventually: async () => undefined,
    })).rejects.toThrow("requires auth=api_key or auth=oauth");
  });
});
