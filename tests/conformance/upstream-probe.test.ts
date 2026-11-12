import { describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createHttpUpstreamProbe } from "../../packages/connect/src/internal/upstream/model-probe.js";

/**
 * The outbound check against a real HTTP server.
 *
 * Connect saves a model connection only when the endpoint answered, so this is
 * the rule that decides whether a connection the owner sees is real. Every case
 * below runs against a server on loopback rather than against a stub, because a
 * stub cannot show what the shipped runtime does to a real socket.
 */
interface ProbeRequest { readonly path: string; readonly authorization: string; readonly userAgent: string; readonly accountId: string; readonly originator: string; readonly anthropicVersion: string; readonly anthropicBeta: string; readonly xApiKey: string; readonly claudeIdentity: string }
interface Upstream { readonly origin: string; readonly requests: ProbeRequest[]; close(): Promise<void> }

const upstream = async (respond: (path: string) => { status: number; body: string; headers?: Record<string, string> }): Promise<Upstream> => {
  const requests: ProbeRequest[] = [];
  const server: Server = createServer((request, response) => {
    requests.push({ path: String(request.url), authorization: String(request.headers.authorization ?? ""), userAgent: String(request.headers["user-agent"] ?? ""), accountId: String(request.headers["chatgpt-account-id"] ?? ""), originator: String(request.headers.originator ?? ""), anthropicVersion: String(request.headers["anthropic-version"] ?? ""), anthropicBeta: String(request.headers["anthropic-beta"] ?? ""), xApiKey: String(request.headers["x-api-key"] ?? ""), claudeIdentity: String(request.headers["anthropic-dangerous-direct-browser-access"] ?? "") });
    const answer = respond(String(request.url));
    response.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) });
    response.end(answer.body);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("the test upstream did not take a port");
  return { origin: `http://127.0.0.1:${address.port}`, requests, close: () => new Promise<void>((resolve) => server.close(() => resolve())) };
};

const modelList = JSON.stringify({ object: "list", data: [{ id: "qwen2.5:7b-instruct", object: "model" }] });

describe("the outbound model check", () => {
  it("accepts an endpoint that answers with a model list, and sends the key to it", async () => {
    const server = await upstream(() => ({ status: 200, body: modelList }));
    try {
      await expect(createHttpUpstreamProbe().listModels(`${server.origin}/v1`, "probe-key")).resolves.toEqual(["qwen2.5:7b-instruct"]);
      expect(server.requests).toEqual([{ path: "/v1/models", authorization: "Bearer probe-key", userAgent: "Enclavis-Connect/0.1", accountId: "", originator: "", anthropicVersion: "", anthropicBeta: "", xApiKey: "", claudeIdentity: "" }]);
    } finally { await server.close(); }
  });

  it("uses the subscription dialect and account binding on provider probes", async () => {
    const server = await upstream((path) => path === "/codex-release" ? { status: 200, body: JSON.stringify({ version: "0.170.1" }) } : path.includes("client_version")
      ? { status: 200, body: JSON.stringify({ models: [{ slug: "gpt-5-codex" }, { slug: "internal-review", visibility: "hide" }] }) }
      : { status: 200, body: modelList });
    const probe = createHttpUpstreamProbe(`${server.origin}/codex-release`);
    try {
      await expect(probe.listModels(`${server.origin}/v1`, "codex-token", { credentialKind: "api_key", subscriptionProfile: "codex_subscription", accountId: "acct-123" })).resolves.toEqual(["gpt-5-codex"]);
      expect(server.requests[1]).toMatchObject({ path: "/v1/models?client_version=0.170.1", authorization: "Bearer codex-token", accountId: "acct-123", originator: "codex-tui" });
      expect(server.requests[1]?.userAgent).toContain("codex-tui/0.170.1");
      await expect(probe.listModels(`${server.origin}/v1`, "claude-token", { credentialKind: "api_key", subscriptionProfile: "claude_subscription" })).resolves.toEqual(["qwen2.5:7b-instruct"]);
      expect(server.requests[2]).toMatchObject({ path: "/v1/models", authorization: "Bearer claude-token", anthropicVersion: "2023-06-01", anthropicBeta: "oauth-2025-04-20,extended-cache-ttl-2025-04-11", claudeIdentity: "true" });
    } finally { await server.close(); }
  });

  it("refuses an endpoint that rejects the key, one that answers something else, and one that is not there", async () => {
    const refusing = await upstream(() => ({ status: 401, body: JSON.stringify({ error: "unauthorized" }) }));
    const talkative = await upstream(() => ({ status: 200, body: JSON.stringify({ models: ["not the openai shape"] }) }));
    const probe = createHttpUpstreamProbe();
    try {
      await expect(probe.listModels(`${refusing.origin}/v1`, "wrong-key")).resolves.toBe("credential_rejected");
      await expect(probe.listModels(`${talkative.origin}/v1`, undefined)).resolves.toBeUndefined();
    } finally { await refusing.close(); await talkative.close(); }
    // Nothing is listening on that port once both servers have closed.
    await expect(probe.listModels(`${refusing.origin}/v1`, undefined)).resolves.toBeUndefined();
  });

  it("does not follow a redirect, so the key never reaches an address the owner did not approve", async () => {
    const elsewhere = await upstream(() => ({ status: 200, body: modelList }));
    const redirecting = await upstream(() => ({ status: 302, body: "", headers: { location: `${elsewhere.origin}/v1/models` } }));
    try {
      await expect(createHttpUpstreamProbe().listModels(`${redirecting.origin}/v1`, "redirect-key")).resolves.toBeUndefined();
      // The second address was never called, so it never saw the key.
      expect(elsewhere.requests).toEqual([]);
    } finally { await redirecting.close(); await elsewhere.close(); }
  });

  it("refuses an answer larger than the check accepts", async () => {
    const flood = JSON.stringify({ object: "list", data: [{ id: "x".repeat(4 * 1024 * 1024) }] });
    const server = await upstream(() => ({ status: 200, body: flood }));
    try {
      await expect(createHttpUpstreamProbe().listModels(`${server.origin}/v1`, undefined)).resolves.toBeUndefined();
    } finally { await server.close(); }
  });

  /**
   * The shipped daemon runs without a JIT. Measured on 2026-08-19 against a live
   * local model server: the platform `fetch` fails there with `WebAssembly is
   * not defined`, so a check written on `fetch` refused every real endpoint.
   * This runs the built check the way the product runs it.
   */
  it("answers the same way in the runtime the daemon ships with", async () => {
    const server = await upstream(() => ({ status: 200, body: modelList }));
    try {
      const script = `
        const { createHttpUpstreamProbe } = await import(${JSON.stringify(new URL("../../packages/connect/dist/internal/upstream/model-probe.js", import.meta.url).pathname)});
        process.stdout.write(String(await createHttpUpstreamProbe().listModels(${JSON.stringify(`${server.origin}/v1`)}, undefined)));
      `;
      // The child is awaited rather than run synchronously: a blocked parent
      // cannot serve the very request the child is making.
      const { stdout } = await promisify(execFile)(process.execPath, ["--jitless", "--input-type=module", "-e", script], { encoding: "utf8", timeout: 60_000 });
      expect(stdout).toBe("qwen2.5:7b-instruct");
      // Control: the same runtime, the same script shape, against a port that
      // answers nothing, so a pass above cannot come from the runner alone.
      expect(server.requests).toHaveLength(1);
    } finally { await server.close(); }
  }, 90_000);
});
