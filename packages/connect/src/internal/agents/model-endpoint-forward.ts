import { randomBytes } from "node:crypto";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import type { OAuthOperations } from "../credentials/oauth-operations.js";
import { mayCarryCredential, sendOutbound, type OutboundDispatchState, type OutboundRequest } from "../upstream/http-request.js";
import { claudeOAuthIdentity, codexUserAgent } from "../upstream/model-probe.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import { grantLifetimeMs, type GrantRegister } from "./grants.js";
import { hasResponsesTerminal } from "./opencode-responses-compat.js";
import { EndpointRefusal, providerRequestId, maximumAnswerBytes, maximumStreamBytes, upstreamTimeoutMs, streamIdleMs, grantWatchMs, credentialReadMs, hasChatCompletionTerminal, beforeDeadline, upstreamUrl, supportsConnectionDialect, subscriptionKind, type AuthenticatedPrincipal, type Relay, type UpstreamCallV1 } from "./model-endpoint-primitives.js";

interface UpstreamForwardOptions {
  readonly credentials: CredentialStore;
  readonly oauth?: OAuthOperations;
  readonly grants: GrantRegister;
}

/**
 * Sends one model call to the owner's upstream with the owner's key.
 *
 * The key is read at the last moment, travels only where it is safe, and no
 * answer that carries it back reaches the agent.
 */
export const createUpstreamForward = ({ credentials, oauth, grants }: UpstreamForwardOptions) => {
  /** The settled connection that serves this model, and the model's own name. */
  const forward = async (call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, relay?: Relay, bufferedSse = false, assertDispatchable?: () => void): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }> => {
    const connection = call.connection;
    if (!supportsConnectionDialect(connection, call.requestPath)) {
      throw new EndpointRefusal(400, "This model connection does not support the requested model dialect.", "unsupported_model_dialect", "not_sent");
    }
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
      const maintained = await beforeDeadline(oauth.maintain({ connectionId: connection.connectionId, grantLocator: { kind: "oauth_grant", account: connection.credentialLocator } }), Math.min(credentialReadMs, lease), subscriptionUnavailable);
      if (maintained.status === "unavailable") throw new EndpointRefusal(401, "This model subscription needs you to sign in again before Connect can call it.", "subscription_unavailable", "not_sent");
    }
    const credential = await beforeDeadline(readConnectionCredential(credentials, connection), Math.min(credentialReadMs, lease), credentialUnavailable);
    const secret = credential.secret;
    // Reading the key took time out of the same pass. What is left of it now,
    // not what was left before, is what this call may have.
    const left = principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs;
    if (!principal.isCurrent()) throw stale;
    if (left <= 0) throw stale;
    // A key only travels where nothing in between can read it or answer in the
    // upstream's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarryCredential(connection.endpoint)) {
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
    // A pass can be given back before it runs out, and an upstream that has
    // gone quiet gives Connect nothing to notice that on. So the pass is read
    // on a clock of its own for as long as the call is out, and a call whose
    // authority has gone ends then, not when the next byte happens to arrive.
    const watch = setInterval(() => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) : principal.budgetMs) <= 0) { fault = "grant"; stop.abort(); } }, grantWatchMs);
    watch.unref();
    try {
      const outboundBase = {
        url: upstreamUrl(connection.endpoint, call.path, call.search),
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: relay === undefined && !bufferedSse ? "application/json" : "text/event-stream",
          // The agent's own named headers go first, so nothing it sends can
          // stand in place of the credential Connect adds.
          ...call.carried,
          ...(secret === undefined ? {} : connection.wireProfile === "gemini_api" ? { "x-goog-api-key": secret, "x-goog-api-client": "enclavis-connect/0.1" } : call.anthropic || connection.wireProfile === "anthropic_api" ? subscriptionKind(connection) === "claude" ? { authorization: `Bearer ${secret}`, "anthropic-version": "2023-06-01", "anthropic-beta": "oauth-2025-04-20,extended-cache-ttl-2025-04-11", ...claudeOAuthIdentity, "x-claude-code-session-id": randomBytes(16).toString("hex"), "x-client-request-id": randomBytes(16).toString("hex") } : { "x-api-key": secret, "anthropic-version": "2023-06-01" } : { authorization: `Bearer ${secret}` }),
          ...(subscriptionKind(connection) === "codex" ? { ...(credential.accountId === undefined ? {} : { "chatgpt-account-id": credential.accountId }), originator: "codex-tui", "user-agent": codexUserAgent() } : {}),
        },
        body: call.body,
        timeoutMs: relay === undefined ? upstreamTimeoutMs : streamIdleMs,
        // Authority bounds duration. No call outlives the pass that began it,
        // however much the upstream keeps sending.
        overallTimeoutMs: Math.max(1, Math.min(relay === undefined ? upstreamTimeoutMs : grantLifetimeMs, left)),
        maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
        stop: stop.signal,
        incremental: relay === undefined ? undefined : {
          head: (status, upstream) => {
            upstreamStatus = status;
            const requestId = providerRequestId(upstream);
            // Error responses are reported with their status and a generic
            // Connect-owned body. Their MIME is not part of the successful
            // model contract, so it must not decide whether their body is
            // passed through or cause the honest upstream status to be lost.
            if (status < 200 || status > 299) { relay.head(status, "application/json", requestId); return; }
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
            return relay === undefined ? true : relay.chunk(bytes);
          },
          drain: relay?.drain,
          // An upstream may hold a finished stream open. The answer is whole,
          // so nothing is gained by waiting for a close that may never come.
          // Responses must still deliver its terminal event and [DONE] trailer
          // to the agent before the upstream read is closed.
          done: () => upstreamStatus >= 200 && upstreamStatus <= 299 && (relay?.done?.() ?? guard.complete()),
        },
      } satisfies Omit<OutboundRequest, "complete">;
    const outbound: OutboundRequest = bufferedSse
        ? { ...outboundBase, complete: call.path === "/responses" ? hasResponsesTerminal : hasChatCompletionTerminal }
        : outboundBase;
      assertDispatchable?.();
      outboundStarted = "possibly_sent";
      answer = await sendOutbound(outbound);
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
      return answer;
    }
    // A stream that stops early and closes tidily reads as a whole answer, so
    // the end has to be said, not merely reached.
    if (streamed && !guard.complete()) throw new EndpointRefusal(502, "The model stopped part way through its answer.", "upstream_incomplete");
    return answer;
  };
  return forward;
};
