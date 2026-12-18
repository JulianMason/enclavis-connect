import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { IncomingMessage } from "node:http";
import type { Duplex } from "node:stream";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import { modelAddressOf, OAUTH_SUBSCRIPTIONS } from "../../contracts/oauth-subscriptions.js";
import { planOf } from "../credentials/oauth-profile.js";
import { closedSignIn } from "../trust/trust-settings.js";
import type { ModelConnectionRow } from "../persistence/model-connection-store.js";
import { recordProviderLimits } from "../persistence/provider-limit-store.js";
import { antigravityCall, createAntigravityUnwrap, unwrapAntigravityWhole } from "../upstream/antigravity.js";
import { mayCarryCredential, sendOutbound, type OutboundDispatchState, type OutboundRequest } from "../upstream/http-request.js";
import { connectionRuleHeaders, ruledBody, ruledFailure } from "../upstream/model-connection-rules.js";
import { claudeOAuthIdentity, codexUserAgent, vertexClaudeAddress } from "../upstream/model-probe.js";
import { speaksMessagesOnly, translatedToMessages, vertexClaudeCall } from "./anthropic-native.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import { geminiNativeCall } from "./gemini-native.js";
import { geminiOnlyPaths, openAiOnlyPaths } from "./model-contract.js";
import type { ModelSessionV1 } from "./model-session.js";
import { providerLimitsFrom } from "./provider-limits.js";
import {
  EndpointRefusal,
  beforeDeadline,
  credentialReadMs,
  grantWatchMs,
  maximumAnswerBytes,
  maximumStreamBytes,
  streamIdleMs,
  upstreamTimeoutMs,
  type AuthenticatedPrincipal,
  type ModelEndpointOptions,
  type Relay,
  type UpstreamCallV1,
} from "./model-endpoint-primitives.js";
import { providerRequestId } from "./model-usage.js";
import { debugTrace, keepDebugRecord, traceChunk, type DebugTrace } from "./model-debug-log.js";

type Tail<T extends unknown[]> = T extends [unknown, ...infer Rest] ? Rest : never;

/**
 * The headers an agent may have carried upstream, by name.
 *
 * Anthropic refuses a call with no version, and an agent names the parts of the
 * API it expects. Both belong to the request the agent wrote. Nothing else the
 * agent sent is passed on: a header Connect does not know the meaning of is a
 * header it cannot say is safe to repeat to the upstream.
 */
const carriedHeaders = ["anthropic-version", "anthropic-beta", "x-client-request-id", "x-claude-code-session-id"] as const;

/** The named headers this request carried, and nothing besides. */
const carriedFrom = (request: IncomingMessage): Readonly<Record<string, string>> => {
  const named: Record<string, string> = {};
  for (const name of carriedHeaders) {
    const value = request.headers[name];
    if (typeof value === "string") named[name] = value;
  }
  return named;
};

/**
 * OpenCode uses generic session-affinity headers for custom providers such as
 * Connect. Its own Zen service requires the same identity under the native
 * x-opencode-session name, so name the conversation's session only to that exact
 * approved upstream.
 */
const openCodeSessionHeaders = (connection: ModelConnectionRow, session: ModelSessionV1): Readonly<Record<string, string>> => {
  let endpoint: URL;
  try { endpoint = new URL(connection.endpoint); } catch { return {}; }
  const provider = connection.provider.trim().toLowerCase();
  if (!["opencode", "opencode-zen", "opencode-go"].includes(provider)
    || endpoint.protocol !== "https:"
    || endpoint.hostname !== "opencode.ai"
    || !/^\/zen\/(?:go\/)?v1\/?$/.test(endpoint.pathname)) return {};
  return { "x-opencode-session": session.key };
};

/**
 * The query names each upstream wire format defines on the paths Connect calls.
 *
 * Anthropic's Messages API takes Claude Code's `beta`, and Gemini streams only
 * when asked with `alt`. Chat Completions and Responses define none, so a name
 * an agent sent for another API does not reach them.
 */
const upstreamQueryNames = (path: string): readonly string[] =>
  path === "/messages" || path === "/messages/count_tokens" ? ["beta"] : path.endsWith(":streamGenerateContent") ? ["alt"]
    : /^\/interactions\/[^/]+$/.test(path) ? ["stream", "last_event_id"] : [];

/**
 * The upstream call address. The endpoint the owner approved is never
 * rewritten, only extended, and the query keeps only the names the path's own
 * wire format defines.
 */
const upstreamUrl = (endpoint: string, path: string, search: string): string => {
  const names = upstreamQueryNames(path);
  const kept = new URLSearchParams([...new URLSearchParams(search)].filter(([name]) => names.includes(name))).toString();
  return `${endpoint.replace(/\/+$/, "")}${path}${kept === "" ? "" : `?${kept}`}`;
};

/**
 * Whether a call is written in the Anthropic dialect.
 *
 * The path the agent chose says which dialect it speaks, and the dialect
 * decides how the owner's key is carried: Anthropic reads a key from
 * `x-api-key`, everything else from `Authorization`. Connect does not translate
 * between the two. An upstream that speaks neither says so itself, and the
 * agent is told what it said.
 */
const anthropicDialect = (path: string): boolean => path === "/v1/messages" || path === "/v1/messages/count_tokens";

const supportsConnectionDialect = (connection: ModelConnectionRow, path: string): boolean =>
  openAiOnlyPaths[path] !== undefined ? connection.wireProfile === "openai_compatible" && connection.subscriptionProfile === "generic_oauth"
    : geminiOnlyPaths[path] !== undefined ? connection.wireProfile === "gemini_api" && /^https:\/\/generativelanguage\.googleapis\.com\//.test(connection.endpoint)
    : geminiNativeCall(path) !== undefined ? connection.wireProfile === "gemini_api"
    : connection.wireProfile === "gemini_api"
    ? path === "/v1/chat/completions" || path === "/v1/responses" || path === "/v1/messages" || path === "/v1/messages/count_tokens"
    : !speaksMessagesOnly(connection) || anthropicDialect(path) || translatedToMessages(path);

type SubscriptionKind = "codex" | "claude";

/** The betas a Claude subscription call needs, after any the agent asked for itself. The 1 hour cache needs none since August 2025. */
const claudeSubscriptionBetas = (asked: string | undefined): string =>
  [...new Set([...(asked ?? "").split(",").map((beta) => beta.trim()).filter(Boolean), "oauth-2025-04-20"])].join(",");

const subscriptionKind = (connection: ModelConnectionRow): SubscriptionKind | undefined =>
  connection.subscriptionProfile === "codex_subscription"
    ? "codex"
    : connection.subscriptionProfile === "claude_subscription" ? "claude" : undefined;

/** The one door every model call goes out by: the owner's key is read, carried and guarded here and nowhere else. */
export const createUpstreamForward = ({ database, credentials, oauth, grants }: Pick<ModelEndpointOptions, "database" | "credentials" | "oauth" | "grants">) => {
  /** Keeps the plan use and limits an answer's headers reported. A reading is a side note, so it never fails the call. */
  const noteProviderLimits = (connection: UpstreamCallV1["connection"], upstream: Readonly<Record<string, string>>): void => {
    try { recordProviderLimits(database, connection.connectionId, connection.generation, new Date().toISOString(), providerLimitsFrom(connection, upstream, Date.now())); }
    catch (error) { console.error(JSON.stringify({ event: "provider_limit_reading_failed", reason: error instanceof Error ? error.name : "unknown" })); }
  };

  /** The settled connection that serves this model, and the model's own name. */
  const sendCall = async (
    trace: DebugTrace | undefined,
    call: UpstreamCallV1,
    token: string | undefined,
    principal: AuthenticatedPrincipal,
    stop: AbortController,
    relay?: Relay,
    wholeTerminal?: (body: string) => boolean,
    assertDispatchable?: () => void,
  ): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string; media?: Buffer }> => {
    const connection = call.connection;
    if (!supportsConnectionDialect(connection, call.requestPath)) {
      const named = openAiOnlyPaths[call.requestPath];
      throw new EndpointRefusal(400, named !== undefined
        ? `The connection ${connection.label} does not serve ${named}. Only an OpenAI or OpenAI compatible connection with an API key does, so Connect did not send it.`
        : geminiOnlyPaths[call.requestPath] !== undefined
          ? `The connection ${connection.label} does not serve interactions. Only a Gemini API key connection at Google's Gemini address does, so Connect did not send it.`
          : `The connection ${connection.label} cannot take this kind of request, so Connect did not send it.`, "unsupported_model_dialect", "not_sent");
    }
    // A plan the owner must turn on in Trust is refused at the call too, so turning it off stops a connection already signed in.
    const closed = closedSignIn(database, planOf(connection));
    if (closed !== undefined) throw new EndpointRefusal(400, `${closed.cause} ${closed.fix}`, "sign_in_unavailable", "not_sent");
    const antigravity = planOf(connection) === OAUTH_SUBSCRIPTIONS.antigravity;
    if (antigravity && !/:(?:stream)?[gG]enerateContent$/.test(call.path)) throw new EndpointRefusal(400, "Antigravity has no way to count tokens before a call, so Connect did not send it.", "unsupported_model_dialect", "not_sent");
    // The pass is read again here, immediately before the owner's key is. A
    // pass that was live when the request arrived may have ended while the
    // request was still being sent, and the key must not be spent on an
    // authority that has already run out.
    const lease = principal.budgetMs;
    if (!principal.isCurrent()) throw new EndpointRefusal(401, "This attachment is no longer current.", "invalid_grant", "not_sent");
    if (lease <= 0) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
    const stale = new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent");
    // A locally stalled credential read is not a lapsed agent grant. Keeping
    // those failures distinct means the user is not sent to reattach or sign
    // in when the macOS credential store is the thing that needs attention.
    const credentialUnavailable = new EndpointRefusal(503, "Connect could not read this model's credential in time.", "credential_unavailable", "not_sent");
    const subscriptionUnavailable = new EndpointRefusal(503, "Connect could not refresh this model subscription in time.", "subscription_unavailable", "not_sent");
    if (isOAuthAccountLabel(connection.accountLabel) && connection.credentialLocator !== undefined) {
      if (oauth === undefined) throw new EndpointRefusal(502, "This model subscription cannot be maintained in this Connect runtime, so Connect did not call it.", "subscription_unavailable", "not_sent");
      const maintained = await beforeDeadline(
        oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator }, ...(connection.outboundProxy === undefined ? {} : { proxy: connection.outboundProxy }) }),
        Math.min(credentialReadMs, lease),
        subscriptionUnavailable,
      );
      if (maintained.status === "unavailable") throw maintained.reason === "refresh_failed" || maintained.reason === "effect_unknown" || maintained.reason === "refresh_in_progress"
        ? new EndpointRefusal(503, "The provider did not renew this sign in just now. Connect kept it; try again in a moment.", "subscription_unavailable", "not_sent")
        : new EndpointRefusal(401, "This model subscription needs you to sign in again before Connect can call it.", "subscription_unavailable", "not_sent");
    }
    const credential = await beforeDeadline(readConnectionCredential(credentials, connection), Math.min(credentialReadMs, lease), credentialUnavailable);
    const secret = credential.secret;
    if (secret !== undefined) trace?.secrets.push(secret);
    if (credential.accountId !== undefined) trace?.secrets.push(credential.accountId);
    // Reading the key took time out of the same pass. What is left of it now,
    // not what was left before, is what this call may have.
    const left = principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs;
    if (!principal.isCurrent()) throw stale;
    if (left <= 0) throw stale;
    // A key only travels where nothing in between can read it or answer in the
    // upstream's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    const address = modelAddressOf(connection.endpoint, credential.accountId);
    if (secret !== undefined && !mayCarryCredential(address)) {
      throw new EndpointRefusal(502, "This model address cannot carry your key safely, so Connect did not call it.", "insecure_endpoint", "not_sent");
    }
    // Nothing the upstream says reaches the agent unread. An upstream that
    // echoes the request it received would hand the owner's key straight back
    // through the one place built to keep it.
    const guard = createStreamGuard(secret);
    let fault: string | undefined;
    let streamed = false;
    let upstreamStatus = 0;
    let outboundStarted: OutboundDispatchState = "not_sent";
    let answer;
    // With error rules, an answer that is not a stream is read whole before its status reaches the agent.
    const readsWhole = connection.rules?.errors !== undefined;
    let held: { readonly status: number; readonly type: string; readonly requestId: string | undefined } | undefined;
    const heldChunks: Buffer[] = [];
    // A pass can be given back before it runs out, and an upstream that has
    // gone quiet gives Connect nothing to notice that on. So the pass is read
    // on a clock of its own for as long as the call is out, and a call whose
    // authority has gone ends then, not when the next byte happens to arrive.
    const watch = setInterval(() => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs) <= 0) { fault = "grant"; stop.abort(); } }, grantWatchMs);
    watch.unref();
    // Claude on Vertex takes Google's token as a bearer, and the version in the body, not a header.
    const vertex = connection.wireProfile === "anthropic_api" && vertexClaudeAddress.test(connection.endpoint);
    let sent: { readonly path: string; readonly body: string; readonly padded?: ReadonlySet<string> } | undefined;
    if (antigravity && credential.accountId === undefined) throw new EndpointRefusal(401, "This Antigravity sign in has no Cloud Code project. Sign in again to Antigravity in Connect.", "subscription_unavailable", "not_sent");
    try { sent = vertex ? vertexClaudeCall(call.path, ruledBody(connection.rules, call.body, call.path)) : antigravity ? antigravityCall(call.path, ruledBody(connection.rules, call.body, call.path), credential.accountId ?? "", call.session?.uuid) : undefined; }
    catch { throw new EndpointRefusal(400, "The request named no model, so Connect did not send it.", "invalid_request", "not_sent"); }
    // Cloud Code wraps each Gemini event; the agent's dialect reads the Gemini event inside.
    const unwrap = antigravity ? createAntigravityUnwrap(sent?.padded) : undefined;
    // A Realtime session opens as a websocket on the model's address, as OpenAI's Realtime WebSocket page says.
    const realtime = call.socket;
    const socketKey = randomBytes(16).toString("base64");
    let upgraded: { readonly socket: Duplex; readonly head: Buffer } | undefined;
    try {
      const outboundBase = {
        url: realtime === undefined ? upstreamUrl(address, sent?.path ?? call.path, call.search) : `${upstreamUrl(address, call.path, "")}?model=${encodeURIComponent(String((JSON.parse(call.body) as { model?: unknown }).model))}`,
        ...(connection.outboundProxy === undefined ? {} : { proxy: connection.outboundProxy }),
        method: realtime === undefined ? call.method ?? "POST" as const : "GET" as const,
        headers: {
          ...(realtime === undefined
            ? { ...(call.method === undefined ? { "content-type": call.form?.type ?? "application/json" } : {}), accept: relay === undefined && wholeTerminal === undefined ? "application/json" : "text/event-stream" }
            : { connection: "Upgrade", upgrade: "websocket", "sec-websocket-version": "13", "sec-websocket-key": socketKey }),
          // The owner's rule headers, then the agent's own named headers, go
          // first, so nothing either sets can stand in place of the credential
          // Connect adds.
          ...connectionRuleHeaders(connection.rules),
          ...(vertex ? Object.fromEntries(Object.entries(call.carried).filter(([name]) => name !== "anthropic-version")) : call.carried),
          // A plan's own client names itself on every call, and the plan answers only that client.
          ...planOf(connection)?.headers,
          ...(secret === undefined
            ? {}
            : vertex || antigravity ? { authorization: `Bearer ${secret}` }
            : connection.wireProfile === "gemini_api"
              ? { "x-goog-api-key": secret, "x-goog-api-client": "enclavis-connect/0.1" }
              : call.anthropic || connection.wireProfile === "anthropic_api"
                ? subscriptionKind(connection) === "claude"
                  ? {
                    authorization: `Bearer ${secret}`,
                    "anthropic-version": "2023-06-01",
                    "anthropic-beta": claudeSubscriptionBetas(call.carried["anthropic-beta"]),
                    ...claudeOAuthIdentity,
                    "x-claude-code-session-id": call.session?.uuid ?? call.carried["x-claude-code-session-id"] ?? randomUUID(),
                    "x-client-request-id": randomBytes(16).toString("hex"),
                  }
                  : { "x-api-key": secret, "anthropic-version": "2023-06-01" }
                : { authorization: `Bearer ${secret}` }),
          ...(subscriptionKind(connection) === "codex"
            ? {
              ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }),
              originator: "codex-tui",
              "user-agent": codexUserAgent(),
              ...(call.session === undefined ? {} : { "session-id": call.session.key }),
            }
            : {}),
        },
        body: realtime !== undefined || call.method !== undefined ? undefined : call.form?.bytes ?? sent?.body ?? ruledBody(connection.rules, call.body, call.path),
        ...(realtime === undefined ? {} : { upgrade: (socket: Duplex, head: Buffer) => { upgraded = { socket, head }; } }),
        timeoutMs: relay === undefined ? upstreamTimeoutMs : streamIdleMs,
        // Authority bounds duration. No call outlives the pass that began it,
        // however much the upstream keeps sending.
        overallTimeoutMs: Math.max(1, Math.min(relay === undefined ? upstreamTimeoutMs : grants.lifetimeMs(), left)),
        maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
        stop: stop.signal,
        incremental: relay === undefined ? undefined : {
          head: (status, upstream) => {
            upstreamStatus = status;
            if (trace !== undefined) { trace.status = status; trace.headers = upstream; }
            noteProviderLimits(connection, upstream);
            const requestId = providerRequestId(upstream);
            // Error responses are reported with their status and a generic
            // Connect-owned body. Their MIME is not part of the successful
            // model contract, so it must not decide whether their body is
            // passed through or cause the honest upstream status to be lost.
            if (status < 200 || status > 299) {
              if (readsWhole) held = { status, type: "application/json", requestId };
              else relay.head(status, "application/json", requestId);
              return;
            }
            const type = allowedContentType(upstream["content-type"])
              ?? (upstream["content-type"] === undefined && connection.subscriptionProfile === "codex_subscription" && call.path === "/responses"
                ? "text/event-stream"
                : undefined);
            // Only these two forms are passed on, and only by name. A type the
            // upstream chooses is a type the upstream controls.
            if (type === undefined) {
              relay.head(status, undefined, requestId);
              console.error(JSON.stringify({
                event: "model_upstream_form_refused",
                profile: connection.subscriptionProfile ?? "api_key",
                requestPath: call.requestPath,
                upstreamPath: call.path,
                status,
                contentTypeState: upstream["content-type"] === undefined ? "missing" : "unsupported",
              }));
              fault = "form";
              stop.abort();
              return;
            }
            // An upstream may answer a request to stream with the whole answer
            // at once, and several do. That is a whole answer, not a stream cut
            // short, so the end marker is looked for only when a stream is what
            // arrived. An agent given a broken connection here simply asks
            // again, and again, and never gets an answer at all.
            streamed = type.startsWith("text/event-stream");
            if (readsWhole && !streamed) { held = { status, type, requestId }; return; }
            relay.head(status, type, requestId);
          },
          chunk: (bytes) => {
            // The pass is read again with every piece that arrives. A stream
            // admitted on a live pass must not keep spending the owner's key
            // after that pass has gone: a launcher killed part way through an
            // answer ends its agent's authority at that moment, not five
            // minutes later.
            if (!principal.isCurrent() || (principal.kind === "grant" && grants.remainingMs(token) <= 0)) { fault = "grant"; stop.abort(); return true; }
            if (!guard.accepts(bytes)) { fault = "key"; stop.abort(); return true; }
            if (trace !== undefined && upstreamStatus >= 200 && upstreamStatus <= 299) traceChunk(trace, bytes);
            const passed = unwrap !== undefined && streamed && upstreamStatus >= 200 && upstreamStatus <= 299 ? unwrap(bytes) : bytes;
            if (passed.length === 0) return true;
            if (held !== undefined) { if (held.status >= 200 && held.status <= 299) heldChunks.push(passed); return true; }
            return relay === undefined ? true : relay.chunk(passed);
          },
          drain: relay?.drain,
          // An upstream may hold a finished stream open. The answer is whole,
          // so nothing is gained by waiting for a close that may never come.
          // Responses must still deliver its terminal event and [DONE] trailer
          // to the agent before the upstream read is closed.
          done: () => upstreamStatus >= 200 && upstreamStatus <= 299 && (relay?.done?.() ?? guard.complete()),
        },
      } satisfies Omit<OutboundRequest, "complete">;
      const outbound: OutboundRequest = wholeTerminal === undefined ? outboundBase : { ...outboundBase, complete: wholeTerminal };
      assertDispatchable?.();
      outboundStarted = "possibly_sent";
      if (trace !== undefined) trace.request = { method: outboundBase.method, url: outboundBase.url, headers: outboundBase.headers, body: outboundBase.body?.toString() ?? "" };
      // A proven-unsent retry still needs current project, grant and consent checks.
      answer = await sendOutbound(assertDispatchable ? { ...outbound, withdrawn: () => {
        assertDispatchable();
        return false;
      } } : outbound);
      if (realtime !== undefined && upgraded !== undefined) {
        // Only the upstream that read this key may take the session.
        if (answer.headers["sec-websocket-accept"] !== createHash("sha1").update(`${socketKey}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`).digest("base64")) {
          upgraded.socket.destroy();
          throw new EndpointRefusal(502, "The model answered the realtime request in a form Connect does not pass on.", "upstream_unsafe", "possibly_sent");
        }
        noteProviderLimits(connection, answer.headers);
        answer = { status: 200, headers: answer.headers, body: await realtime.open(upgraded.socket, upgraded.head, secret, stop.signal) };
      }
      if (call.requestPath === "/v1/realtime/client_secrets" && trace !== undefined) {
        try { const value = (JSON.parse(answer.body) as { value?: unknown }).value; if (typeof value === "string") trace.secrets.push(value); } catch { /* not JSON; kept as it came */ }
      }
      if (trace !== undefined) Object.assign(trace, { status: answer.status, headers: answer.headers, body: answer.body });
      if (relay === undefined) noteProviderLimits(connection, answer.headers);
    } catch (error) {
      if (fault === "grant") throw new EndpointRefusal(401, "This request's Connect grant ended while the model was answering.", "invalid_grant", outboundStarted);
      if (fault === "key") throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect stopped it.", "upstream_unsafe", outboundStarted);
      if (fault === "form") throw new EndpointRefusal(502, "The model answered in a form Connect does not pass on.", "upstream_unsafe", outboundStarted);
      throw error;
    } finally {
      clearInterval(watch);
    }
    if (relay === undefined) {
      if (carriesSecret(answer.body, secret)) throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect withheld it.", "upstream_unsafe");
      const ruled = ruledFailure(connection.rules, answer.status, answer.body);
      if (ruled !== undefined) return { ...answer, status: 429, body: ruled };
      return antigravity && answer.status >= 200 && answer.status <= 299 ? { ...answer, body: unwrapAntigravityWhole(answer.body, sent?.padded) } : answer;
    }
    if (held !== undefined) {
      const ruled = ruledFailure(connection.rules, held.status, held.status >= 200 && held.status <= 299 ? Buffer.concat(heldChunks).toString("utf8") : answer.body);
      if (ruled !== undefined) { relay.head(429, "application/json", held.requestId); return { ...answer, status: 429, body: ruled }; }
      relay.head(held.status, held.type, held.requestId);
      for (const bytes of heldChunks) relay.chunk(bytes);
    }
    // A stream that stops early and closes tidily reads as a whole answer, so
    // the end has to be said, not merely reached.
    if (streamed && !guard.complete()) throw new EndpointRefusal(502, "The model stopped part way through its answer.", "upstream_incomplete");
    return answer;
  };

  /** One call, with its record kept when the owner has the connection's request log on. */
  const forwardOnce = async (...args: Tail<Parameters<typeof sendCall>>): ReturnType<typeof sendCall> => {
    const trace = args[0].linkedContext ? undefined : debugTrace(database, args[0].connection);
    if (trace === undefined) return sendCall(undefined, ...args);
    try {
      const answer = await sendCall(trace, ...args);
      keepDebugRecord(database, args[0].connection.connectionId, trace);
      return answer;
    } catch (error) {
      keepDebugRecord(database, args[0].connection.connectionId, trace, error);
      throw error;
    }
  };

  // The calls each connection with a concurrency rule has out, and those waiting their turn in arrival order.
  const lanes = new Map<string, { out: number; readonly waiting: (() => void)[] }>();
  /** Waits for a free place on the connection, and gives back how to free it. A place freed goes straight to the longest waiter. */
  const turn = async (connection: ModelConnectionRow, stop: AbortSignal): Promise<() => void> => {
    const rule = connection.rules?.concurrency;
    if (rule === undefined) return () => {};
    const key = `${connection.connectionId}\u0000${connection.generation}`;
    const lane = lanes.get(key) ?? { out: 0, waiting: [] };
    lanes.set(key, lane);
    const free = (): void => {
      const next = lane.waiting.shift();
      if (next !== undefined) { next(); return; }
      lane.out -= 1;
      if (lane.out === 0) lanes.delete(key);
    };
    if (lane.out < rule.limit && lane.waiting.length === 0) { lane.out += 1; return free; }
    await new Promise<void>((resolve, reject) => {
      const go = (): void => { clearTimeout(timer); stop.removeEventListener("abort", quit); resolve(); };
      const quit = (): void => {
        const at = lane.waiting.indexOf(go);
        if (at < 0) return;
        lane.waiting.splice(at, 1);
        clearTimeout(timer);
        stop.removeEventListener("abort", quit);
        reject(new EndpointRefusal(503, `${connection.label} already has ${rule.limit} call${rule.limit === 1 ? "" : "s"} out, the most you allowed, and none finished within ${rule.waitSeconds} second${rule.waitSeconds === 1 ? "" : "s"}.`, "connection_busy", "not_sent"));
      };
      const timer = setTimeout(quit, rule.waitSeconds * 1000);
      stop.addEventListener("abort", quit, { once: true });
      lane.waiting.push(go);
    });
    return free;
  };

  /** A subscription whose token the provider refused renews it once and asks again; a refusal says nothing was done, so asking again is safe. */
  const forward = async (...args: Parameters<typeof forwardOnce>): ReturnType<typeof forwardOnce> => {
    const free = await turn(args[0].connection, args[3].signal);
    try { return await forwardRenewing(...args); } finally { free(); }
  };
  const forwardRenewing = async (...args: Parameters<typeof forwardOnce>): ReturnType<typeof forwardOnce> => {
    const answer = await forwardOnce(...args);
    const [{ connection }, , principal] = args;
    if (answer.status !== 401 && answer.status !== 403 || oauth === undefined || !isOAuthAccountLabel(connection.accountLabel) || connection.credentialLocator === undefined) return answer;
    const renewed = await beforeDeadline(
      oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator }, force: true, ...(connection.outboundProxy === undefined ? {} : { proxy: connection.outboundProxy }) }),
      Math.min(credentialReadMs, principal.budgetMs),
      new EndpointRefusal(503, "Connect could not refresh this model subscription in time.", "subscription_unavailable", "not_sent"),
    ).catch(() => undefined);
    return renewed?.status === "refreshed" ? forwardOnce(...args) : answer;
  };

  return forward;
};

export {
  carriedFrom,
  openCodeSessionHeaders,
  anthropicDialect,
};
