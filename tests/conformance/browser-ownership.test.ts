import { describe, expect, it } from "vitest";
import { parseBrowserOpenReceiptOutput } from "../../packages/connect/src/contracts/validation.ts";

describe("observed browser ownership", () => {
  it("makes the public CLI reject a non-redeemed receipt", () => {
    expect(() => parseBrowserOpenReceiptOutput(JSON.stringify({ schema: "BrowserOpenReceiptV1", status: "pass", mechanism: "macos-open-command", open_exit_status: 0, target_origin: "http://127.0.0.1:1", target_fragment: "#ticket=<redacted>", ticket_sha256: "a".repeat(64), issued_at: "2026-01-01T00:00:00.000Z", open_returned_at: "2026-01-01T00:00:01.000Z", redeemed_at: "2026-01-01T00:00:02.000Z", session_issued: false, raw_capability_persisted: false }))).toThrow("Connect browser open failed: invalid BrowserOpenReceiptV1");
  });
});
