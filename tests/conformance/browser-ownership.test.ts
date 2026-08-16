import { describe, expect, it } from "vitest";
import { createGateBrowserOpener, openObservedBrowser } from "../../scripts/c0-live.mjs";

describe("observed browser ownership", () => {
  it("closes a launched browser while preserving the observation failure", async () => {
    const original = new Error("forced observation failure");
    let closed = false;
    const observer = { close: async () => { closed = true; } };
    await expect(openObservedBrowser({ open: async () => "capability", launch: async () => observer, browserUrl: () => "http://127.0.0.1:1/#ticket=x", navigate: async () => { throw original; } })).rejects.toBe(original);
    expect(closed).toBe(true);
  });

  it("binds the gate opener to the observed browser helper", async () => {
    const observer = { close: async () => undefined };
    const open = async () => "capability";
    const launch = async () => observer;
    const navigate = async (observed, url) => ({ observed, url });
    const openGateBrowser = createGateBrowserOpener({ open, launch, navigate, browserUrl: () => "http://127.0.0.1:1/#ticket=x" });

    await expect(openGateBrowser()).resolves.toEqual({ observer, url: "http://127.0.0.1:1/#ticket=x", rendered: { observed: observer, url: "http://127.0.0.1:1/#ticket=x" }, output: "capability" });
  });
});
