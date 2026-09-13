import { describe, expect, it } from "vitest";
import { observePublicBrowserHandoff, openOwnedBrowserProjection } from "../../scripts/c0-live.mjs";
import { parseBrowserOpenReceiptOutput } from "../../packages/connect/src/contracts/validation.ts";
import { navigateAndObserve } from "../../scripts/observe-public-ui.mjs";

describe("observed browser ownership", () => {
  it("reloads a same-document ticket navigation before observing the page", async () => {
    const methods: string[] = [];
    const documents = [
      1,
      JSON.stringify({ url: "http://127.0.0.1:1/", ready: "complete", document_time_origin: 1, text: "One local connection point.", projection: {} }),
      JSON.stringify({ url: "http://127.0.0.1:1/", ready: "loading", document_time_origin: 2, text: "One local connection point.", projection: {} }),
      JSON.stringify({ url: "http://127.0.0.1:1/", ready: "complete", document_time_origin: 2, text: "One local connection point.", projection: {} }),
    ];
    const observer = {
      requestTrace: { status: 0 },
      cdp: {
        send: async (method: string) => { methods.push(method); return method === "Page.navigate" ? { frameId: "frame" } : {}; },
        evaluate: async () => documents.shift(),
      },
    };
    const observation = await navigateAndObserve(observer, "http://127.0.0.1:1/#ticket=private", ["One local connection point."]);
    expect(methods).toEqual(["Page.navigate", "Page.reload"]);
    expect(observation.document_time_origin).toBe(2);
    expect(documents).toHaveLength(0);
  });

  it("does not reload a navigation that created a new document", async () => {
    const methods: string[] = [];
    const documents = [
      1,
      JSON.stringify({ url: "http://127.0.0.1:1/", ready: "complete", document_time_origin: 2, text: "One local connection point.", projection: {} }),
    ];
    const observer = {
      requestTrace: { status: 0 },
      cdp: {
        send: async (method: string) => { methods.push(method); return method === "Page.navigate" ? { frameId: "frame", loaderId: "loader" } : {}; },
        evaluate: async () => documents.shift(),
      },
    };
    await navigateAndObserve(observer, "http://127.0.0.1:1/#ticket=private", ["One local connection point."]);
    expect(methods).toEqual(["Page.navigate"]);
  });

  it("closes a launched browser while preserving the observation failure", async () => {
    const original = new Error("forced observation failure");
    let closed = false;
    const observer = { close: async () => { closed = true; } };
    await expect(openOwnedBrowserProjection({ issue: async () => ({ origin: "http://127.0.0.1:1", ticket: "x", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z" }), launch: async () => observer, publicHandoffCompleted: true, navigate: async () => { throw original; } })).rejects.toBe(original);
    expect(closed).toBe(true);
  });

  it("accepts only a redeemed public handoff receipt", async () => {
    await expect(observePublicBrowserHandoff({ open: async () => JSON.stringify({ schema: "BrowserOpenReceiptV1", status: "pass", mechanism: "macos-open-command", open_exit_status: 0, target_origin: "http://127.0.0.1:1", target_fragment: "#ticket=<redacted>", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z", open_returned_at: "2026-01-01T00:00:01.000Z", redeemed_at: "2026-01-01T00:00:02.000Z", session_issued: true, raw_capability_persisted: false }) })).resolves.toMatchObject({ receipt: { schema: "BrowserOpenReceiptV1", session_issued: true } });
    await expect(observePublicBrowserHandoff({ open: async () => JSON.stringify({ schema: "BrowserOpenReceiptV1", status: "pass", mechanism: "macos-open-command", open_exit_status: 0, target_origin: "http://127.0.0.1:1", target_fragment: "#ticket=<redacted>", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z", open_returned_at: "2026-01-01T00:00:01.000Z", redeemed_at: "2026-01-01T00:00:02.000Z", session_issued: false, raw_capability_persisted: false }) })).rejects.toThrow(/invalid BrowserOpenReceiptV1/);
  });

  it("makes the public CLI reject a non-redeemed receipt", () => {
    expect(() => parseBrowserOpenReceiptOutput(JSON.stringify({ schema: "BrowserOpenReceiptV1", status: "pass", mechanism: "macos-open-command", open_exit_status: 0, target_origin: "http://127.0.0.1:1", target_fragment: "#ticket=<redacted>", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z", open_returned_at: "2026-01-01T00:00:01.000Z", redeemed_at: "2026-01-01T00:00:02.000Z", session_issued: false, raw_capability_persisted: false }))).toThrow("Connect browser open failed: invalid BrowserOpenReceiptV1");
  });

  it("binds the owned opener to a different owner-issued ticket", async () => {
    const observer = { close: async () => undefined };
    const launch = async () => observer;
    const navigate = async (observed, url) => ({ observed, url });
    const openGateBrowser = () => openOwnedBrowserProjection({ issue: async () => ({ origin: "http://127.0.0.1:1", ticket: "x", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z" }), launch, navigate, publicHandoffCompleted: true });

    await expect(openGateBrowser()).resolves.toMatchObject({ observer, url: "http://127.0.0.1:1/#ticket=x", rendered: { observed: observer, url: "http://127.0.0.1:1/#ticket=x" }, ticket_sha256: "a".repeat(64) });
  });

  it("does not allow an owned observer before public handoff completion", async () => {
    await expect(openOwnedBrowserProjection({ issue: async () => ({ origin: "http://127.0.0.1:1", ticket: "x", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z" }), launch: async () => ({ close: async () => undefined }), publicHandoffCompleted: false, navigate: async () => undefined })).rejects.toThrow(/C0-LIVE owned browser observer existed before public handoff completion/);
  });
});
