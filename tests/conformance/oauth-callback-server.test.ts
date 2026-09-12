import { describe, expect, it, vi } from "vitest";
import { request } from "node:http";
import { startOAuthCallbackServer } from "../../packages/connect/src/internal/credentials/oauth-callback-server.js";

const get = (url: string): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  const call = request(url, { method: "GET" }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
  });
  call.on("error", reject);
  call.end();
});

const getAtLoopback = (hostname: "127.0.0.1" | "::1", port: number, path: string, host = `localhost:${port}`): Promise<{ readonly status: number; readonly body: string }> => new Promise((resolve, reject) => {
  const call = request({ hostname, port, path, method: "GET", setHost: false, headers: { host } }, (response) => {
    let body = "";
    response.setEncoding("utf8");
    response.on("data", (chunk) => { body += chunk; });
    response.on("end", () => resolve({ status: response.statusCode ?? 0, body }));
  });
  call.on("error", reject);
  call.end();
});

describe("the OAuth callback listener", () => {
  it("uses no Desktop session and gives a browser callback only to the matching pending operation", async () => {
    const calls: unknown[] = [];
    const callbacks = await startOAuthCallbackServer({
      begin: async () => { throw new Error("not used"); },
      status: async () => ({ status: "rejected", reason: "unknown_operation" }),
      pendingSubscriptionProfiles: () => ["codex_subscription"],
      reconcileExpiredAuthorizations: async () => undefined, reconcile: async () => undefined,
      completeByState: async (value) => { calls.push(value); return value.state === "right-state" ? { status: "succeeded", operationId: "op-1", provider: "google" } : { status: "rejected", reason: "invalid_callback" }; },
      complete: async (value) => { calls.push(value); return value.state === "right-state" ? { status: "succeeded", operationId: value.operationId, provider: "google" } : { status: "rejected", reason: "invalid_callback" }; },
    }, ["codex_subscription"] as const);
    try {
      await expect(getAtLoopback("127.0.0.1", 1455, "/auth/callback")).resolves.toMatchObject({ status: 400 });
      await callbacks.prepareProfile("generic_oauth");
      await callbacks.releaseProfile("generic_oauth");
      expect(callbacks.origin).toMatch(/^http:\/\/localhost:\d+$/);
      const port = Number(new URL(callbacks.origin).port);
      await expect(getAtLoopback("127.0.0.1", port, "/oauth/callback?state=wrong-state&code=provider-code")).resolves.toMatchObject({ status: 404 });
      await expect(getAtLoopback("127.0.0.1", port, "/oauth/callback?state=right-state&code=provider-code", `127.0.0.1:${port}`)).resolves.toMatchObject({ status: 400 });
      await expect(getAtLoopback("::1", port, "/?state=wrong-state&code=provider-code")).resolves.toMatchObject({ status: 400 });
      const accepted = await getAtLoopback("::1", port, "/?state=right-state&code=provider-code");
      expect(accepted.status).toBe(200);
      expect(accepted.body).toContain("Authorization completed");
      expect(calls).toEqual([{ state: "wrong-state", code: "provider-code" }, { state: "right-state", code: "provider-code" }]);
      await expect(get(`${callbacks.origin}/?state=wrong-state&code=provider-code`)).resolves.toMatchObject({ status: 400 });
      await expect(get(`${callbacks.origin}/v1/ui/session`)).resolves.toMatchObject({ status: 404 });
    } finally {
      await callbacks.close();
    }
  });

  it("re-arms a restored fixed listener before its old expiry", async () => {
    vi.useFakeTimers();
    const operations = {
      begin: async () => { throw new Error("not used"); },
      status: async () => ({ status: "rejected", reason: "unknown_operation" as const }),
      pendingSubscriptionProfiles: () => ["codex_subscription" as const],
      reconcileExpiredAuthorizations: async () => undefined,
      reconcile: async () => undefined,
      completeByState: async () => ({ status: "rejected" as const, reason: "invalid_callback" as const }),
      complete: async () => ({ status: "rejected" as const, reason: "invalid_callback" as const }),
    };
    const callbacks = await startOAuthCallbackServer(operations, ["codex_subscription"] as const);
    try {
      await vi.advanceTimersByTimeAsync(9 * 60_000);
      await callbacks.prepareProfile("codex_subscription");
      await vi.advanceTimersByTimeAsync(2 * 60_000);
      await expect(getAtLoopback("127.0.0.1", 1455, "/auth/callback")).resolves.toMatchObject({ status: 400 });
    } finally {
      await callbacks.close();
      vi.useRealTimers();
    }
  });
});
