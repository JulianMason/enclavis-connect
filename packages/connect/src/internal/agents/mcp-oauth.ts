import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { credentialLocator } from "../credentials/os-credential-store.js";
import { liveAttachments } from "../persistence/attachment-store.js";
import { readAttachmentCredential } from "./attachment-credentials.js";

const clientId = "com.enclavis.connect.codex";
const codeLifetimeMs = 60_000;
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const equal = (left: string, right: string): boolean => {
  const a = Buffer.from(digest(left), "hex"); const b = Buffer.from(digest(right), "hex");
  return a.length === b.length && timingSafeEqual(a, b);
};
const callback = (value: string): boolean => /^http:\/\/127\.0\.0\.1:[1-9][0-9]{3,4}\/callback\/[A-Za-z0-9_-]{12,128}$/.test(value);
const challenge = (value: string | null): value is string => value !== null && /^[A-Za-z0-9_-]{43,128}$/.test(value);
const form = (raw: string): URLSearchParams | undefined => raw.length <= 16_384 ? new URLSearchParams(raw) : undefined;
const codeParts = (code: string): { attachmentId: string; generation: number } | undefined => {
  const match = /^([0-9a-f-]{36})\.([1-9][0-9]*)\.([A-Za-z0-9_-]{43})$/.exec(code);
  return match === null ? undefined : { attachmentId: match[1], generation: Number(match[2]) };
};
export const mcpOAuthLocator = (attachmentId: string, generation: number) => credentialLocator(`${attachmentId}:mcp-oauth`, "oauth_operation", generation);

interface PendingCode { readonly code: string; readonly challenge: string; readonly clientId: string; readonly callback: string; readonly resource: string; readonly expiresAt: number }
export interface McpOAuthResponse { readonly status: number; readonly body?: Readonly<Record<string, unknown>>; readonly redirect?: string }

/** Local OAuth issuer for Codex's documented streamable-HTTP MCP login. */
export const createMcpOAuthIssuer = (database: DatabaseSync, credentials: CredentialStore, origin: () => string) => {
  const redeeming = new Set<string>();
  const resource = (): string => `${origin()}/mcp`;
  const metadata = (): McpOAuthResponse => ({ status: 200, body: { issuer: origin(), authorization_endpoint: `${origin()}/oauth/authorize`, token_endpoint: `${origin()}/oauth/token`, response_types_supported: ["code"], grant_types_supported: ["authorization_code"], code_challenge_methods_supported: ["S256"] } });
  const protectedResource = (): McpOAuthResponse => ({ status: 200, body: { resource: resource(), authorization_servers: [origin()], bearer_methods_supported: ["header"] } });
  const authorize = async (url: URL): Promise<McpOAuthResponse> => {
    const resources = url.searchParams.getAll("resource");
    const redirectUri = url.searchParams.get("redirect_uri");
    const requested = resources.length === 0 ? undefined : resources.every((value) => value === resource()) ? resources[0] : undefined;
    if (url.searchParams.get("response_type") !== "code" || url.searchParams.get("client_id") !== clientId || requested !== resource() || !callback(redirectUri ?? "") || url.searchParams.get("code_challenge_method") !== "S256" || !challenge(url.searchParams.get("code_challenge"))) return { status: 400, body: { error: "invalid_request" } };
    const attachment = liveAttachments(database).find((row) => row.agentId === "codex" && row.credentialToolKey === "invoke" && row.verifierDigest !== undefined);
    if (attachment === undefined) return { status: 403, body: { error: "access_denied" } };
    const code = `${attachment.attachmentId}.${attachment.generation}.${randomBytes(32).toString("base64url")}`;
    const pending: PendingCode = { code, challenge: url.searchParams.get("code_challenge")!, clientId, callback: redirectUri!, resource: requested, expiresAt: Date.now() + codeLifetimeMs };
    await credentials.put(mcpOAuthLocator(attachment.attachmentId, attachment.generation), JSON.stringify(pending));
    const next = new URL(redirectUri!); next.searchParams.set("code", code); const state = url.searchParams.get("state"); if (state !== null) next.searchParams.set("state", state);
    return { status: 302, redirect: next.toString() };
  };
  const token = async (raw: string): Promise<McpOAuthResponse> => {
    const value = form(raw); const code = value?.get("code"); const parts = code === null || code === undefined ? undefined : codeParts(code);
    if (value?.get("grant_type") !== "authorization_code" || parts === undefined || value.get("client_id") !== clientId || !callback(value.get("redirect_uri") ?? "") || !challenge(value.get("code_verifier"))) return { status: 400, body: { error: "invalid_request" } };
    if (redeeming.has(code!)) return { status: 400, body: { error: "invalid_grant" } };
    redeeming.add(code!);
    try {
      const rawPending = await credentials.read(mcpOAuthLocator(parts.attachmentId, parts.generation));
      let pending: PendingCode | undefined; try { pending = JSON.parse(rawPending ?? "") as PendingCode; } catch { pending = undefined; }
      if (pending === undefined || pending.expiresAt <= Date.now() || !equal(pending.code, code!) || pending.clientId !== clientId || pending.callback !== value.get("redirect_uri") || pending.resource !== resource() || createHash("sha256").update(value.get("code_verifier")!).digest("base64url") !== pending.challenge) return { status: 400, body: { error: "invalid_grant" } };
      const attachment = liveAttachments(database).find((row) => row.attachmentId === parts.attachmentId && row.generation === parts.generation && row.agentId === "codex" && row.credentialToolKey === "invoke" && row.verifierDigest !== undefined);
      const secret = attachment === undefined ? undefined : await readAttachmentCredential(credentials, attachment.attachmentId, attachment.generation, attachment.verifierDigest!);
      if (secret === undefined) return { status: 400, body: { error: "invalid_grant" } };
      await credentials.remove(mcpOAuthLocator(parts.attachmentId, parts.generation));
      // Validity is attachment-generation-bound and revoked by lifecycle, not
      // controlled by an independent wall-clock TTL.
      return { status: 200, body: { access_token: secret, token_type: "Bearer" } };
    } finally { redeeming.delete(code!); }
  };
  return { protectedResource, metadata, authorize, token };
};
