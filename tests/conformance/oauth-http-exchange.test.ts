import { afterEach, describe, expect, it } from "vitest";
import { createServer, type Server } from "node:http";
import { createHttpOAuthExchange } from "../../packages/connect/src/internal/credentials/oauth-http-exchange.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => { for (const close of cleanup.splice(0).reverse()) await close(); });

const token = (payload: Record<string, unknown>): string => [
  Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString("base64url"),
  Buffer.from(JSON.stringify(payload)).toString("base64url"),
  "unsigned-test-signature",
].join(".");

const tokenEndpoint = async (body: Record<string, unknown>): Promise<string> => {
  const server: Server = createServer((_request, response) => { response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify(body)); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("token endpoint did not bind");
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}/token`;
};

const tokenErrorEndpoint = async (): Promise<string> => {
  const server: Server = createServer((_request, response) => { response.writeHead(400, { "content-type": "text/html" }); response.end("<!doctype html><title>Authorization error</title>"); });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") throw new Error("token endpoint did not bind");
  cleanup.push(() => new Promise<void>((resolve) => server.close(() => resolve())));
  return `http://127.0.0.1:${address.port}/token`;
};

describe("the OAuth token exchange trust boundary", () => {
  it("extracts and validates the Codex account claim from a bounded id_token payload", async () => {
    const endpoint = await tokenEndpoint({ access_token: "codex-access", id_token: token({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-from-id-token" } }) });
    const grant = await createHttpOAuthExchange()({ kind: "authorization_code", subscriptionProfile: "codex_subscription", tokenEndpoint: endpoint, clientId: "client", redirectUri: "http://127.0.0.1/callback", code: "code", codeVerifier: "verifier" });
    expect(grant).toMatchObject({ accessToken: "codex-access", accountId: "acct-from-id-token" });
  });

  it("prefers the validated top-level account and ignores malformed or unsafe JWT claims", async () => {
    const topLevel = await tokenEndpoint({ access_token: "access", account_id: "acct-top-level", id_token: token({ "https://api.openai.com/auth": { chatgpt_account_id: "acct-from-token" } }) });
    await expect(createHttpOAuthExchange()({ kind: "authorization_code", subscriptionProfile: "codex_subscription", tokenEndpoint: topLevel, clientId: "client", redirectUri: "http://127.0.0.1/callback", code: "code", codeVerifier: "verifier" })).resolves.toMatchObject({ accountId: "acct-top-level" });
    const unsafe = await tokenEndpoint({ access_token: "access", id_token: token({ "https://api.openai.com/auth": { chatgpt_account_id: "acct with spaces" } }) });
    await expect(createHttpOAuthExchange()({ kind: "authorization_code", subscriptionProfile: "codex_subscription", tokenEndpoint: unsafe, clientId: "client", redirectUri: "http://127.0.0.1/callback", code: "code", codeVerifier: "verifier" })).resolves.not.toHaveProperty("accountId");
  });

  it("classifies an HTML provider error by HTTP status before attempting JSON parsing", async () => {
    const endpoint = await tokenErrorEndpoint();
    await expect(createHttpOAuthExchange()({ kind: "authorization_code", subscriptionProfile: "codex_subscription", tokenEndpoint: endpoint, clientId: "client", redirectUri: "http://127.0.0.1/callback", code: "code", codeVerifier: "verifier" }))
      .rejects.toEqual(expect.objectContaining({ name: "Error", message: "OAuth token endpoint rejected the authorization code" }));
  });
});
