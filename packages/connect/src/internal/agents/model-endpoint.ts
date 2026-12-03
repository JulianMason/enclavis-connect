import { createHash, randomBytes } from "node:crypto";
import { createServer, type Server } from "node:http";
import { readConnectionCredential } from "../credentials/connection-secret.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";
import { listCatalogueModels, listModelConnections } from "../persistence/model-connection-store.js";
import { readDefaultModelRoute } from "../persistence/model-route-store.js"; import { catalogueRouteId, modelRouteFor, modelSwitchedOffText } from "../persistence/model-switch-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { findLiveAttachment, liveAttachments } from "../persistence/attachment-store.js";
import { resolveHarnessToken, touchHarnessToken } from "../persistence/harness-token-store.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";
import { attachmentRepairRequired } from "../persistence/attachment-repair-store.js";
import { agentDisplayName } from "./agent-adapter.js";
import { resolveCurrentAttachmentCredential } from "./attachment-credentials.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound, type OutboundDispatchState, type OutboundRequest } from "../upstream/http-request.js";
import { deliverArtifact, issueArtifactTicket, redeemArtifactTicket } from "./artifact-delivery.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import { answerMcpMessage, mcpSessionOf, negotiatedVersion, newMcpSession, type McpAnswer } from "./mcp-resource.js";
import { anthropicToChatCompletion, chatToAnthropic, speaksMessagesOnly, translatedToMessages } from "./anthropic-native.js";
import { createElicitationBroker } from "./mcp-elicitation.js";
import { HARNESS_STOPPED_TEXT, waitForOwner } from "./approval-wait.js";
import { endHeldCall, heldCallsSince } from "../persistence/held-call-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { chatRequestToResponses, completedCodexResponse, createResponsesToChatCompletionsStreamRewriter, hasResponsesTerminal, responsesToChatCompletion, responsesToChatCompletions } from "./codex-chat-compat.js";
import { chatToMessage, chatToMessages, chatToResponse, chatToResponses, hasAdditionalTools, lowerOllamaAdditionalTools, messagesToChat, needsChatCompatibility, responsesToChat, type ModelConversionFailure, type ModelConversionState } from "./opencode-responses-compat.js";
import { isWireArray, isWireObject, parseWireObject, type WireObject } from "./wire-value.js";
import { createOllamaAdditionalToolsStreamRewriter } from "./ollama-additional-tools.js";
import { chatCompletionToSse, GeminiDialectRefusal, geminiLostSignature, geminiNativeCall, geminiNativeUpstream, chatToGemini, createGeminiToChatStreamRewriter, geminiToChatCompletion, geminiTokenCount } from "./gemini-native.js";
import { normalizeModelRequest } from "./model-contract.js"; import { chatSseToGemini, geminiToChatRequest } from "./gemini-inbound.js";
import { claudeOAuthIdentity, codexUserAgent } from "../upstream/model-probe.js";
import { canonicalJson } from "../canonical-json.js";
import { ModelDispatchabilityError, ModelInvocationConflictError, type ModelDeliveryOwnerV1, type ModelPhysicalResultV1 } from "../../catalogue/model-delivery.js";
import { currentModelAttempt, markConnectionCheck } from "../persistence/invocation-store.js";
import { externalMcpDisplayName, externalMcpScopedPath, isExternalMcpAttachment } from "./external-mcp-client.js";
import { askToConnect, harnessWhoami } from "../persistence/tool-scope-store.js";
import { receiveWebhook } from "../../catalogue/webhook-trigger.js";
import { answerSignIn, signInChallenge } from "./oauth-server.js";

import { modelCards } from "./model-endpoint-cards.js";
import { createHostedModelRelay } from "./model-endpoint-hosted.js";
import { askStreamUsage, refusesStreamUsage, relayModelAnswer } from "./model-endpoint-relay.js";
import { providerLimitsFrom } from "./provider-limits.js";
import { recordProviderLimits } from "../persistence/provider-limit-store.js";
import { connectPaused, isHeld, PAUSED_TEXT } from "../persistence/connect-hold-store.js";
import { enclavisChatAgentId } from "./enclavis-chat-caller.js";
import { EndpointRefusal, invocationOutcomeClass, openCodeSessionHeaders, codexFailureStatus, codexFailureEvidence, asks, toolNamed, refuses, providerErrorCode, providerRequestId, retryAfterMs, usageFromBody, toolPath, maximumRequestBytes, maximumAnswerBytes, maximumStreamBytes, upstreamTimeoutMs, streamIdleMs, grantWatchMs, maximumCallsAtOnce, maximumRequestsAtOnce, credentialReadMs, claudeLocalModelAlias, affinityPattern, hasChatCompletionTerminal, headers, send, sendRaw, sendArtifact, failure, carriedFrom, bearer, readBody, beforeDeadline, upstreamUrl, relayedPaths, anthropicDialect, supportsConnectionDialect, subscriptionKind, normalizeCodexSubscriptionRequest, countsTokensOnly, rememberedPort, rememberPort, bindLoopback, type AuthenticatedPrincipal, type ModelEndpoint, type ModelEndpointOptions, type Relay, type UpstreamCallV1 } from "./model-endpoint-primitives.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

export const startModelEndpoint = async ({ database, credentials, oauth, grants, catalogue, enclavis, modelDelivery, artifacts, witness, addressFile, isAgentCurrent, observeExternalMcpHandshake }: ModelEndpointOptions): Promise<ModelEndpoint> => {
  /**
   * The owner's own name for each tool source.
   *
   * Read at the moment it is needed, never held, because the owner may connect
   * or end a source between one message and the next, and a held copy would
   * name a source that is gone or miss one that is there.
   */
  const sourceNames = (): ReadonlyMap<string, string> => new Map(listToolConnections(database).map((row) => [row.connectionId, row.label]));

  let origin = "";
  let carrying = 0;
  // A connection that refused stream_options and then answered without it is
  // not asked again. This is held in memory only, so a restart asks once more.
  const refusingStreamUsage = new Set<string>();
  const elicitations = createElicitationBroker();
  // Tool requests still open, by caller and MCP request id, so a cancellation notice can name one.
  const openRequests = new Map<string, { readonly attachmentId: string; readonly since: string; stopped: boolean }>();
  let reading = 0;
  const { hostedModels, hostedModelNamed, relayHostedModel } = createHostedModelRelay(enclavis, witness);

  /** Keeps the plan use and limits an answer's headers reported. A reading is a side note, so it never fails the call. */
  const noteProviderLimits = (connection: UpstreamCallV1["connection"], upstream: Readonly<Record<string, string>>): void => {
    try { recordProviderLimits(database, connection.connectionId, connection.generation, new Date().toISOString(), providerLimitsFrom(connection, upstream, Date.now())); }
    catch (error) { console.error(JSON.stringify({ event: "provider_limit_reading_failed", reason: error instanceof Error ? error.name : "unknown" })); }
  };

  /** The settled connection that serves this model, and the model's own name. */
  const forward = async (call: UpstreamCallV1, token: string | undefined, principal: AuthenticatedPrincipal, stop: AbortController, relay?: Relay, bufferedSse = false, assertDispatchable?: () => void): Promise<{ status: number; headers: Readonly<Record<string, string>>; body: string }> => {
    const connection = call.connection;
    if (!supportsConnectionDialect(connection, call.requestPath)) {
      throw new EndpointRefusal(400, `The connection ${connection.label} cannot take this kind of request, so Connect did not send it.`, "unsupported_model_dialect", "not_sent");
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
      if (maintained.status === "unavailable") throw maintained.reason === "refresh_failed" || maintained.reason === "effect_unknown" || maintained.reason === "refresh_in_progress"
        ? new EndpointRefusal(503, "The provider did not renew this sign in just now. Connect kept it; try again in a moment.", "subscription_unavailable", "not_sent")
        : new EndpointRefusal(401, "This model subscription needs you to sign in again before Connect can call it.", "subscription_unavailable", "not_sent");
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
        overallTimeoutMs: Math.max(1, Math.min(relay === undefined ? upstreamTimeoutMs : grants.lifetimeMs(), left)),
        maximumBytes: relay === undefined ? maximumAnswerBytes : maximumStreamBytes,
        stop: stop.signal,
        incremental: relay === undefined ? undefined : {
          head: (status, upstream) => {
            upstreamStatus = status;
            noteProviderLimits(connection, upstream);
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
      return answer;
    }
    // A stream that stops early and closes tidily reads as a whole answer, so
    // the end has to be said, not merely reached.
    if (streamed && !guard.complete()) throw new EndpointRefusal(502, "The model stopped part way through its answer.", "upstream_incomplete");
    return answer;
  };

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, async (request, response) => {
    // Counted here, before a single byte of the body is read. A caller who
    // opens more requests than this endpoint will serve is told so straight
    // away rather than after Connect has held a megabyte for each of them.
    if (reading >= maximumRequestsAtOnce) { send(response, 503, failure("Connect is reading as many requests as it can. Ask again in a moment.", "too_many_calls")); return; }
    reading += 1;
    let requestFinished = false;
    let responseFinished = false;
    const releaseReading = (): void => { if (requestFinished && responseFinished) reading -= 1; };
    const finishRequest = (): void => { if (!requestFinished) { requestFinished = true; releaseReading(); } };
    request.once("end", finishRequest);
    request.once("error", finishRequest);
    request.once("close", finishRequest);
    response.once("close", () => { responseFinished = true; releaseReading(); });
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const askedUrl = new URL(request.url ?? "/", origin);
      let path = askedUrl.pathname;
      const scopedToolkitMatch = /^\/mcp\/toolkits\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      const scopedToolkitId = scopedToolkitMatch?.[1];
      const isMcpRequest = path === toolPath || scopedToolkitId !== undefined;

      if (path === "/healthz" && (request.method === "GET" || request.method === "HEAD")) { send(response, 200, { status: "ok" }); return; }

      // Claude Code checks an Anthropic gateway with this unauthenticated HEAD
      // before it asks its configured key helper for a model request. It is a
      // liveness response only: no state, catalogue, or credential is exposed.
      if (path === "/api/hello" && request.method === "HEAD") {
        response.writeHead(200, { "content-length": 0 });
        response.end();
        return;
      }

      if (await answerSignIn(request, response, askedUrl, origin, database)) return;
      // A webhook trigger: a signed call from a program on this Mac starts a built tool run, under the rules of a schedule.
      const webhook = /^\/webhooks\/([0-9a-f-]{36})$/.exec(path);
      if (webhook !== null) { const body = request.method === "POST" ? await readBody(request).catch(() => undefined) : undefined; const answer = body === undefined ? { status: request.method === "POST" ? 413 : 405, message: request.method === "POST" ? "Send a JSON body of at most 64 KiB." : "Send a POST." } : await receiveWebhook(database, credentials, webhook[1]!, request.headers, body); send(response, answer.status, { message: answer.message }); return; }
      const ticketedArtifact = /^\/artifacts\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/.exec(path);
      if (ticketedArtifact !== null && request.method === "GET") {
        if (!redeemArtifactTicket(ticketedArtifact[2], ticketedArtifact[1], artifacts)) { send(response, 401, failure("This artifact link is invalid or expired.", "invalid_grant")); return; }
        deliverArtifact(response, artifacts, ticketedArtifact[1]);
        return;
      }
      const token = bearer(request);
      const watchedStagingCredential = token !== undefined && witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token);
      let attachment = token === undefined ? undefined : await resolveCurrentAttachmentCredential(database, credentials, token, () => liveAttachments(database), true);
      if (attachment?.lifecycleState === "staging" && !isExternalMcpAttachment(attachment) && !watchedStagingCredential) attachment = undefined;
      // A settled attachment must still point at this endpoint. A staging
      // attachment is different: its exact credential is admitted only while
      // the canary witness watches it, so the current-route probe must not
      // veto the canary before the agent can prove that route.
      if (attachment?.lifecycleState === "attached" && !(await isAgentCurrent(attachment.agentId))) {
        const repairFirst = attachmentRepairRequired(database, attachment.attachmentId, attachment.generation);
        send(response, 401, failure(repairFirst ? `Repair ${agentDisplayName(attachment.agentId) ?? "this harness"} in Connect.` : "This attachment no longer reaches the current Connect endpoint.", "invalid_grant"));
        return;
      }
      if (attachment !== undefined && isExternalMcpAttachment(attachment)) {
        if (!isMcpRequest || scopedToolkitId !== attachment.toolkitId || path !== externalMcpScopedPath(attachment.toolkitId)) {
          send(response, 403, failure("This external client credential is valid only at its Toolkit-scoped MCP address.", "invalid_scope"));
          return;
        }
      } else if (scopedToolkitId !== undefined) {
        send(response, 403, failure("This Toolkit-scoped MCP address requires its external client attachment.", "invalid_scope"));
        return;
      }
      // A named token the person made acts as its harness, for tools only, while it is live.
      const named = attachment === undefined ? resolveHarnessToken(database, token) : undefined;
      if (named !== undefined) touchHarnessToken(database, named.tokenId);
      const principal: AuthenticatedPrincipal | undefined = attachment === undefined
          ? named !== undefined ? { kind: "token", agentId: named.agentId, tokenId: named.tokenId, budgetMs: Math.max(0, Math.min(300_000, named.expiresAt === null ? 300_000 : Date.parse(named.expiresAt) - Date.now())), isCurrent: () => resolveHarnessToken(database, token)?.tokenId === named.tokenId }
          : (grants.holds(token) ? { kind: "grant", agentId: grants.ownerOf(token), budgetMs: grants.remainingMs(token), isCurrent: () => grants.holds(token) } : undefined)
        : { kind: "attachment", agentId: attachment.agentId, attachmentId: attachment.attachmentId, generation: attachment.generation, budgetMs: 300_000, isCurrent: () => liveAttachments(database).some((row) => row.attachmentId === attachment.attachmentId && row.generation === attachment.generation && (row.lifecycleState === "attached" || row.lifecycleState === "staging")) && !attachmentRepairRequired(database, attachment.attachmentId, attachment.generation) };
      if (principal === undefined) {
        if (token !== undefined && witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token)) console.error(JSON.stringify({ event: "agent_canary_mcp_stage", agentId: "unknown", canaryStage: "authentication", authenticated: false, answered: false, failureClass: "invalid_grant" }));
        const body = JSON.stringify(failure("This request carried no live Connect grant.", "invalid_grant"));
        response.writeHead(401, { ...headers, ...isMcpRequest ? { "www-authenticate": signInChallenge(origin) } : {}, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      if (principal.kind === "token" && !isMcpRequest) { send(response, 403, failure("A harness token reaches Connect's tools only. Models stay with the harness's own attachment.", "invalid_scope")); return; }
      // While the owner has Connect paused, or has just detached this harness, it gets the reason and nothing else.
      const stopped = connectPaused(database) ? { text: PAUSED_TEXT, code: "connect_paused" } : principal.agentId !== undefined && isHeld(database, "harness", principal.agentId) ? { text: "This harness was detached from Connect.", code: "harness_detached" } : undefined;
      // Listing models runs nothing, and Codex drops the body of a refused model list, so a paused harness still lists them and hears the pause on its first real call.
      const listsModels = request.method === "GET" && (path === "/v1/models" || path === "/v1beta/models");
      if (stopped !== undefined && !isMcpRequest && !(listsModels && stopped.code === "connect_paused")) { send(response, 403, failure(stopped.text, stopped.code)); return; }

      const artifact = /^\/artifacts\/([0-9a-f-]{36})$/.exec(path);
      if (artifact !== null && request.method === "GET") {
        deliverArtifact(response, artifacts, artifact[1]);
        return;
      }

      if (isMcpRequest && request.method === "POST") {
        let message: unknown;
        try { message = JSON.parse(await readBody(request)) as unknown; }
        catch (error) { send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: error instanceof EndpointRefusal ? "Connect accepts a message of at most 1 MiB. Send a larger tool in parts: save_tool with stage: true for each part, then once without stage." : "Connect could not read that message." } }); return; }
        // The pass is read again now the body is here. A request may be sent
        // slowly enough that the pass it arrived with has since ended, and work
        // done after that is work nobody authorized.
        if (!principal.isCurrent()) { send(response, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This request's Connect authority ended before its message arrived." } }); return; }
        // whoami reads and runs nothing, so it answers while paused too: the pause is part of its answer. ask_to_connect only hands back a link.
        if (asks(message, "tools/call") && (toolNamed(message) === "whoami" || toolNamed(message) === "ask_to_connect")) {
          const asked = toolNamed(message) === "ask_to_connect" ? askToConnect(database, principal.agentId, (message as { params?: { arguments?: { service?: unknown } } }).params?.arguments?.service) : undefined;
          const answer = asked === undefined ? harnessWhoami(database, principal.agentId, (principal.agentId === undefined ? undefined : agentDisplayName(principal.agentId) ?? signedInAppName(database, principal.agentId)) ?? externalMcpDisplayName) : asked.ok ? { link: asked.link, next: asked.text } : undefined;
          send(response, 200, { jsonrpc: "2.0", id: (message as { id?: unknown }).id ?? null, result: { content: [{ type: "text", text: answer === undefined ? asked!.text : JSON.stringify(answer) }], ...(answer === undefined ? {} : { structuredContent: answer }), isError: answer === undefined } });
          return;
        }
        // Every answer names the version this session speaks: the one initialize settled on, which the harness then sends back.
        const version = negotiatedVersion(asks(message, "initialize") ? (message as { params?: { protocolVersion?: unknown } }).params?.protocolVersion : request.headers["mcp-protocol-version"]);
        const principalKey = principal.kind === "attachment" ? `attachment:${principal.attachmentId}:${principal.generation}` : principal.kind === "token" ? `token:${principal.tokenId}` : `grant:${createHash("sha256").update(token ?? "").digest("hex")}`;
        // The harness took back a request: its waiting approval or held send ends; a call already sent upstream runs on.
        if (asks(message, "notifications/cancelled")) {
          const open = openRequests.get(`${principalKey}\n${JSON.stringify((message as { params?: { requestId?: unknown } }).params?.requestId ?? null)}`);
          if (open !== undefined) {
            open.stopped = true;
            const ended = heldCallsSince(database, open.attachmentId, open.since).filter((invocationId) => endHeldCall(database, invocationId, "cancelled", HARNESS_STOPPED_TEXT, new Date().toISOString()));
            if (ended.length > 0) projectionChanged(database);
          }
          response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 }); response.end(); return;
        }
        if (stopped !== undefined && !asks(message, "initialize") && !asks(message, "notifications/initialized") && !asks(message, "tools/list") && !asks(message, "ping")) {
          send(response, 403, { jsonrpc: "2.0", id: typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null, error: { code: -32003, message: stopped.text, data: { reason: stopped.code } } });
          return;
        }
        if (elicitations.settles(principalKey, message)) { response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 }); response.end(); return; }
        elicitations.observe(principalKey, message, principal.isCurrent);
        if (attachment?.lifecycleState === "staging" && isExternalMcpAttachment(attachment)
          && !asks(message, "initialize") && !asks(message, "notifications/initialized") && !asks(message, "tools/list")) {
          const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
          send(response, 403, { jsonrpc: "2.0", id: errorId, error: { code: -32003, message: "Complete this MCP app's initialization and tools/list handshake before calling tools." } });
          return;
        }
        // A tool call holds a socket to the source while it runs, exactly as a
        // model call does, so the same bound answers both.
        if (carrying >= maximumCallsAtOnce) { send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect is carrying as many calls as it can. Ask again in a moment." } }); return; }
        carrying += 1;
        const stream = elicitations.open(principalKey, request, response, headers, version, principal.budgetMs);
        let gone = false;
        response.once("close", () => { gone = true; });
        const requestKey = typeof message === "object" && message !== null && "id" in message ? `${principalKey}\n${JSON.stringify((message as { id?: unknown }).id ?? null)}` : undefined;
        const open = { attachmentId: "", since: new Date().toISOString(), stopped: false };
        let answer: McpAnswer;
        let completedInvocation = false;
        let invocationOutcome: string | undefined;
        try {
          // Every agent at this address is one caller for now. Telling them
          // apart is the attachment's job, and no part of a pass belongs in a
          // call's stored identity. What is left of that pass is the time the
          // call has: authority ends when the pass does.
          const agentId = principal.agentId;
        const currentAttachment = principal.kind === "attachment" ? attachment : (agentId === undefined ? undefined : findLiveAttachment(database, agentId));
          if (principal.kind === "attachment" && currentAttachment?.credentialToolKey !== "invoke") { send(response, 403, { jsonrpc: "2.0", id: null, error: { code: -32003, message: "This attachment is not authorised for MCP tools." } }); return; }
          // The grant owner is the endpoint's authenticated agent identity. Use
          // its current durable attachment for Toolkit policy resolution; the
          // old literal was only a pre-Toolkit compatibility fallback.
          open.attachmentId = currentAttachment?.attachmentId ?? "local-agent";
          if (requestKey !== undefined) openRequests.set(requestKey, open);
          answer = await answerMcpMessage(catalogue, sourceNames(), currentAttachment?.attachmentId ?? "local-agent", message, principal.budgetMs, (artifactId) => { const ticket = issueArtifactTicket(artifacts, artifactId, principal.isCurrent, principal.budgetMs); return ticket === undefined ? `${origin}/artifacts/${artifactId}` : `${origin}/artifacts/${artifactId}/${ticket}`; }, artifacts, () => { completedInvocation = true; }, (outcome) => { invocationOutcome = invocationOutcomeClass(outcome); if (watchedStagingCredential) markConnectionCheck(database, outcome.invocationId); }, stream.elicit, async (outcome) => await waitForOwner(database, outcome, principal.budgetMs, () => gone, () => open.stopped), mcpSessionOf(request.headers["mcp-session-id"]));
        } catch {
          // A malformed source result or a local implementation fault must not
          // tear down the HTTP request.  Agents receive one valid JSON-RPC
          // internal error and can safely decide whether to retry.
          const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
          answer = { status: 200, value: { jsonrpc: "2.0", id: errorId, error: { code: -32603, message: "Connect could not complete this tool operation." } } };
        } finally {
          carrying -= 1;
          if (requestKey !== undefined && openRequests.get(requestKey) === open) openRequests.delete(requestKey);
        }
        // A listing proves only that the agent can reach Connect and discover
        // the catalogue. It must never satisfy the attachment tool canary:
        // that claim means this exact tool actually ran upstream.
        const answered = answer.status >= 200 && answer.status <= 299 && !refuses(answer.value);
        const calledTool = asks(message, "tools/call") ? toolNamed(message) : undefined;
        if (attachment?.lifecycleState === "staging") {
          // SAFETY: MCP answers are locally constructed JSON values; the tag check establishes the wire-object representation used below.
          const answerValue = Object.prototype.toString.call(answer.value) === "[object Object]" ? answer.value as WireObject : undefined;
          const resultValue = isWireObject(answerValue?.result) ? answerValue.result : undefined;
          const tools = isWireArray(resultValue?.tools) ? resultValue.tools : [];
          const canaryStage = asks(message, "initialize") ? "initialize" : asks(message, "tools/list") ? "tools_list" : asks(message, "tools/call") ? "tools_call" : "other";
          const advertisedInvoke = canaryStage === "tools_list" && tools.some((tool) => isWireObject(tool) && tool.name === "invoke");
          const failureClass = canaryStage !== "tools_call" ? answered ? "none" : "refused" : completedInvocation ? "none" : answered ? "incomplete" : "refused";
          console.error(JSON.stringify({ event: "agent_canary_mcp_stage", agentId: attachment.agentId, canaryStage, authenticated: true, answered, advertisedInvoke, toolName: calledTool, completedInvocation, responseStatus: answer.status, failureClass, invocationOutcome }));
          const externalStage = canaryStage === "initialize" && answered ? "initialize" : canaryStage === "tools_list" && answered && advertisedInvoke ? "tools_list" : undefined;
          if (externalStage !== undefined && isExternalMcpAttachment(attachment) && observeExternalMcpHandshake !== undefined) {
            try { await observeExternalMcpHandshake(attachment.attachmentId, attachment.generation, externalStage); }
            catch { console.error(JSON.stringify({ event: "external_mcp_handshake_settlement_failed", generation: attachment.generation, stage: externalStage })); }
          }
        }
        if (answered && completedInvocation && calledTool === "invoke") witness?.saw(token, "tool", calledTool);
        if (stream.finish(answer.value)) return;
        if (answer.value === undefined) { response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 }); response.end(); return; }
        const body = JSON.stringify(answer.value);
        response.writeHead(answer.status, { ...headers, "mcp-protocol-version": version, ...(asks(message, "initialize") ? { "mcp-session-id": newMcpSession() } : {}), "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      // Every answer here comes back on the call that asked for it. A client
      // that opens a stream to wait for messages Connect never sends is told
      // so, in the words its protocol uses, rather than told there is nothing
      // at this address.
      if (isMcpRequest && (request.method === "GET" || request.method === "DELETE")) {
        const body = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect answers on the request that asked. It holds no stream open." } });
        response.writeHead(405, { ...headers, allow: "POST", "mcp-protocol-version": negotiatedVersion(request.headers["mcp-protocol-version"]), "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      const requestedModel = /^\/(?:v1\/|v1beta\/)?models\/([^/:]+)$/.exec(path);
      if (requestedModel !== null && request.method === "GET") {
        let modelId: string;
        try { modelId = decodeURIComponent(requestedModel[1]); } catch { send(response, 404, failure("That model is not available through Connect.", "unknown_model")); return; }
        const hosted = await hostedModelNamed(modelId);
        if (hosted !== undefined) { send(response, 200, { id: modelId, object: "model", owned_by: "enclavis", name: hosted.item.label }); return; }
        const model = listCatalogueModels(database).find((entry) => entry.operationKey === modelId);
        if (model === undefined) { send(response, 404, failure("That model is not available through Connect.", "unknown_model")); return; }
        send(response, 200, path.startsWith("/v1beta/") ? { name: `models/${model.operationKey}`, displayName: model.operationKey, supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"] } : { id: model.operationKey, object: "model", owned_by: "enclavis-connect", name: model.operationKey });
        return;
      }

      if (path === "/v1beta/models" && request.method === "GET") { send(response, 200, { models: [...new Set(listCatalogueModels(database).map((row) => row.operationKey))].map((name) => ({ name: `models/${name}`, displayName: name, supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"] })) }); return; }
      if (path === "/v1/models" && request.method === "GET") {
        const hosted = await hostedModels();
        const modelRows = [
          ...listCatalogueModels(database).map((row) => ({ id: row.operationKey, label: row.operationKey, owner: "enclavis-connect" })),
          ...hosted.items.map((item) => ({ id: `enclavis/${item.address.operationKey}`, label: item.label, owner: "enclavis" })),
        ];
        const models = modelCards(modelRows);
        // Codex reads its catalogue from `models`; OpenAI-compatible clients
        // read `data`. Both name the same immutable local catalogue.
        send(response, 200, { object: "list", data: models, models });
        return;
      }

      let geminiCall = geminiNativeCall(path);
      const upstreamPath = relayedPaths[path] ?? (geminiCall === undefined ? undefined : path);
      if (upstreamPath !== undefined && request.method === "POST") {
        let asked: ReturnType<typeof parseWireObject>;
        try { asked = parseWireObject(JSON.parse(await readBody(request, maximumRequestBytes))); }
        catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        if (asked === undefined) { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        if (geminiCall !== undefined) asked = { ...asked, model: geminiCall.model, stream: geminiCall.method === "streamGenerateContent" };
        const normalized = geminiCall === undefined ? normalizeModelRequest(path, asked) : { model: geminiCall.model };
        if (normalized === undefined) { send(response, 400, failure("Name the model to use.", "invalid_request")); return; }
        const counted = countsTokensOnly(path);
        const affinityHeader = request.headers["x-enclavis-affinity-key"];
        const affinityKey = affinityHeader === undefined ? undefined : Array.isArray(affinityHeader) ? undefined : affinityPattern.test(affinityHeader) && principal.kind === "attachment" ? affinityHeader : undefined;
        if (affinityHeader !== undefined && affinityKey === undefined) { send(response, 400, failure("The affinity key is invalid.", "invalid_request")); return; }
        // Pi selects a custom provider as `provider/model`, but OpenAI wire
        // requests must name the model that Connect catalogued.  The provider
        // prefix is Connect-owned and has no upstream meaning.
        const requestedModel = normalized.model;
        const routedModel = requestedModel.startsWith("enclavis-connect/") ? requestedModel.slice("enclavis-connect/".length) : requestedModel;
        const model = requestedModel === claudeLocalModelAlias && principal.agentId === "claude-code" && principal.kind === "attachment"
          ? attachment?.credentialModelKey ?? requestedModel
          : routedModel;
        if (model === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (model.startsWith("enclavis/")) {
          if (counted) { send(response, 400, failure("Hosted token counting is not available through this contract.", "unsupported_model_dialect")); return; }
          if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
          const idempotencyKeyHeader = request.headers["idempotency-key"];
          const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
          const stop = new AbortController();
          const halt = (): void => { if (!response.writableEnded) stop.abort(); };
          response.once("close", halt);
          carrying += 1;
          try { await relayHostedModel(response, principal, path, askedUrl.search, asked, model, token, idempotencyKey, stop.signal); }
          catch (error) { if (!response.headersSent) send(response, error instanceof EndpointRefusal ? error.status : 502, error instanceof EndpointRefusal ? failure(error.plain, error.kind) : failure("The hosted model did not answer.", "upstream_unavailable")); else if (!response.writableEnded) response.destroy(); }
          finally { response.off("close", halt); carrying -= 1; }
          return;
        }
        const way = modelRouteFor(database, model); const route = way === "off" ? undefined : way;
        // A count goes where a call by this name would go: an owner's named route first, then the catalogue.
        const named = counted && route !== undefined && route.routeId !== "default" && route.routeId !== catalogueRouteId ? route.targets[0] : undefined;
        const countModel = named?.upstreamModelId ?? model;
        const connection = named !== undefined ? listModelConnections(database).find((row) => row.connectionId === named.connectionId && row.generation === named.connectionGeneration && row.lifecycleState === "connected" && row.enabled) : counted ? (() => {
          const offeredModels = listCatalogueModels(database).filter((row) => row.operationKey === model);
          const legacyRoute = readDefaultModelRoute(database);
          const offered = legacyRoute === undefined
            ? (offeredModels.length === 1 ? offeredModels[0] : undefined)
            : offeredModels.find((row) => row.connectionId === legacyRoute.connectionId && row.connectionGeneration === legacyRoute.connectionGeneration) ?? (offeredModels.length === 1 ? offeredModels[0] : undefined);
          return offered === undefined ? undefined : listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
        })() : undefined;
        if (way === "off" || route === undefined && connection === undefined) { send(response, way === "off" ? 403 : 404, way === "off" ? failure(modelSwitchedOffText, "model_disabled") : failure("No connected model of that name.", "unknown_model")); return; }
        if (model !== requestedModel) asked = { ...asked, model };
        if (counted && connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        // A native Gemini call to a model no Gemini connection serves is asked as Chat and answered as Gemini.
        const geminiAnswer = geminiCall !== undefined && !counted && route !== undefined && !route.targets.some((target) => listModelConnections(database).some((row) => row.connectionId === target.connectionId && row.wireProfile === "gemini_api")) ? geminiCall : undefined;
        if (geminiAnswer !== undefined) { try { asked = geminiToChatRequest(asked); } catch (error) { send(response, 400, failure(`Connect cannot carry ${error instanceof GeminiDialectRefusal ? error.message : "this request"} from a Gemini request to ${model}, so it did not send it.`, "unsupported_model_dialect")); return; } path = "/v1/chat/completions"; geminiCall = undefined; }
        if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
        // An agent that walks away must not leave a call running upstream in
        // its name, so its going stops the call it started.
        const stop = new AbortController();
        const halt = (): void => { if (!response.writableEnded) stop.abort(); };
        response.once("close", halt);
        if (!counted) {
          let observedCodexFailure: ModelConversionFailure | undefined;
          let refusedDialect: string | undefined;
          const idempotencyKeyHeader = request.headers["idempotency-key"];
          const attachmentId = principal.kind === "attachment" ? principal.attachmentId : (principal.agentId === undefined ? undefined : findLiveAttachment(database, principal.agentId)?.attachmentId) ?? `grant:${principal.agentId ?? "local"}`;
          const idempotencyKey = Array.isArray(idempotencyKeyHeader) ? "" : idempotencyKeyHeader ?? "";
          const invocationId = createHash("sha256").update(idempotencyKey.length > 0 ? `${attachmentId}:${idempotencyKey}` : `${attachmentId}:${Date.now()}:${randomBytes(16).toString("hex")}`).digest("hex");
          const delivery: Parameters<ModelDeliveryOwnerV1["deliver"]>[0] = {
            identity: { invocationId, request: { attachmentId, clientRequestId: idempotencyKey.length > 0 ? idempotencyKey : invocationId, catalogueRevision: route!.revision }, resourceAddress: JSON.stringify({ schema: "ModelRouteAddressV1", authorityId: "local", routeId: route!.routeId, routeGeneration: route!.generation, modelId: model }), inputDigest: createHash("sha256").update(JSON.stringify(asked)).digest("hex"), requestInline: null, policyContext: JSON.stringify({ schema: "InvocationPolicyContextV1", version: "no_toolkit", action: "allow", sourceMinimum: "allow" }) },
            modelId: model,
            routeId: route!.routeId,
            routeGeneration: route!.generation,
            attachmentId,
            attachmentGeneration: principal.kind === "attachment" ? principal.generation : 0,
            affinityKey,
            transport: async (lease, output): Promise<ModelPhysicalResultV1> => {
              if (watchedStagingCredential) markConnectionCheck(database, invocationId);
              const targetConnection = listModelConnections(database).find((candidate) => candidate.connectionId === lease.target.connectionId && candidate.generation === lease.target.connectionGeneration && candidate.lifecycleState === "connected" && candidate.enabled);
              if (targetConnection === undefined) return { outcome: "proved_not_dispatched", reason: "target_stale_before_send" };
              const assertDispatchable = (): void => { if (!principal.isCurrent() || (principal.kind === "grant" ? grants.remainingMs(token) <= 0 : principal.budgetMs <= 0)) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant", "not_sent"); lease.assertDispatchable(); };
              const codexChatCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/chat/completions";
              const codexMessagesCompatibility = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/messages" && principal.agentId === "claude-code";
              const codexCompatibility = codexChatCompatibility || codexMessagesCompatibility;
              const nativeGemini = targetConnection.wireProfile === "gemini_api" && geminiCall === undefined;
              const nativeMessages = !nativeGemini && speaksMessagesOnly(targetConnection) && translatedToMessages(path);
              const native = nativeGemini || nativeMessages;
              const outboundAsked = { ...asked, model: lease.target.upstreamModelId };
              const compatibility = codexCompatibility || !speaksMessagesOnly(targetConnection) && targetConnection.wireProfile !== "gemini_api" && (geminiAnswer !== undefined || needsChatCompatibility(targetConnection.provider, path, outboundAsked, targetConnection.endpoint));
              const directCodexResponses = targetConnection.subscriptionProfile === "codex_subscription" && path === "/v1/responses" && !compatibility;
              const upstreamRequest = codexCompatibility ? normalizeCodexSubscriptionRequest(codexMessagesCompatibility ? { ...chatRequestToResponses(messagesToChat(outboundAsked)), stream: true } : chatRequestToResponses(outboundAsked)) : directCodexResponses ? normalizeCodexSubscriptionRequest(outboundAsked) : targetConnection.provider === "ollama" ? lowerOllamaAdditionalTools(outboundAsked) : outboundAsked;
              const usageKey = `${targetConnection.connectionId}:${targetConnection.generation}`;
              const chatUpstream = geminiCall !== undefined || native || codexCompatibility ? undefined : compatibility ? path === "/v1/messages" ? messagesToChat(outboundAsked) : path === "/v1/chat/completions" ? upstreamRequest : responsesToChat(outboundAsked) : path === "/v1/chat/completions" ? upstreamRequest : undefined;
              const chatUsage = chatUpstream === undefined || refusingStreamUsage.has(usageKey) ? undefined : askStreamUsage(chatUpstream);
              // A streamed answer Connect rewrites carries the provider usage to the harness only when the harness asked for it.
              const harnessAsksUsage = !askStreamUsage(asked).added;
              let nativeRequest: WireObject | undefined;
              let oneCall = false;
              if (native) {
                try {
                  const chat: WireObject = path === "/v1/messages" ? messagesToChat(outboundAsked, nativeGemini) : path === "/v1/chat/completions" ? outboundAsked : responsesToChat(outboundAsked);
                  nativeRequest = nativeMessages ? chatToAnthropic(chat) : chatToGemini(chat, usageKey);
                  oneCall = chat.parallel_tool_calls === false;
                } catch (error) {
                  if (error instanceof GeminiDialectRefusal) refusedDialect = `The Gemini connection ${targetConnection.label} cannot take ${error.message}. Connect did not send the request.`;
                  return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send", ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
                }
                if (nativeRequest === undefined) {
                  refusedDialect = `The connection ${targetConnection.label} cannot take this request as it was asked, as the Messages API has no field for a part of it. Connect did not send the request.`;
                  return { outcome: "proved_not_dispatched", reason: "unsupported_dialect_before_send", message: refusedDialect };
                }
              }
              const nativeGeminiStreaming = nativeGemini && asked.stream === true && path === "/v1/chat/completions";
              const call: UpstreamCallV1 = geminiCall !== undefined ? { connection: targetConnection, requestPath: path, ...geminiNativeUpstream(geminiCall, lease.target.upstreamModelId, outboundAsked), carried: {}, anthropic: false } : { connection: targetConnection, requestPath: path, path: nativeMessages ? "/messages" : nativeGemini ? `/models/${encodeURIComponent(lease.target.upstreamModelId)}:${nativeGeminiStreaming ? "streamGenerateContent" : "generateContent"}` : codexCompatibility ? "/responses" : compatibility ? "/chat/completions" : upstreamPath, search: nativeGeminiStreaming ? "?alt=sse" : native || geminiAnswer !== undefined ? "" : askedUrl.search, body: JSON.stringify(native ? nativeRequest : codexCompatibility ? upstreamRequest : chatUsage?.request ?? chatUpstream ?? upstreamRequest), carried: native ? {} : { ...(compatibility ? {} : carriedFrom(request)), ...openCodeSessionHeaders(targetConnection, request, invocationId) }, anthropic: nativeMessages || !nativeGemini && !compatibility && anthropicDialect(path) };
              // Sent once more without the usage Connect added, and only when the
              // provider named that field in a refusal before any byte went out.
              const withoutStreamUsage = (status: number | undefined, body: string | Buffer | undefined): UpstreamCallV1 | undefined =>
                chatUsage?.added === true && refusesStreamUsage(status, body) ? { ...call, body: JSON.stringify(chatUpstream) } : undefined;
              // Recorded only once the retry without it completed, so a cut retry leaves usage on.
              let usageRetried = false;
              const rememberRefusal = (): void => {
                if (!usageRetried) return;
                refusingStreamUsage.add(usageKey);
                console.error(JSON.stringify({ event: "model_stream_usage_refused", provider: targetConnection.provider }));
              };
              const answerGemini = (chatSse: string, requestId: string | undefined, usage: ReturnType<typeof usageFromBody>): ModelPhysicalResultV1 => {
                const gemini = canonicalJson(chatSseToGemini(chatSse, model));
                if (gemini === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: requestId, usage };
                if (geminiAnswer?.method === "streamGenerateContent") { const body = `data: ${gemini}\r\n\r\n`; response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" }); output.emit(Buffer.from(body), () => response.write(body)); output.finishStream("text/event-stream"); }
                else output.completeJson(gemini);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: geminiAnswer?.method === "streamGenerateContent" ? "stream" : "json", providerRequestId: requestId, usage };
              };
              carrying += 1;
              try {
              if (native) {
                if (nativeGeminiStreaming) {
                  const rewrite = createGeminiToChatStreamRewriter(model, usageKey, harnessAsksUsage, oneCall);
                  const relayed = await relayModelAnswer(forward, response, call, token, principal, stop, rewrite, false, output, assertDispatchable);
                  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) {
                    refusedDialect = geminiLostSignature(targetConnection.label, relayed.status, relayed.body?.toString("utf8") ?? "");
                    return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? ""), ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
                  }
                  if (relayed.completed && relayed.outputStarted && rewrite.succeeded()) { witness?.saw(token, "model", model); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
                  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
                }
                const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) {
                  // A past tool call Gemini refuses for its lost signature is answered with that cause, typed as a dialect gap.
                  refusedDialect = nativeGemini ? geminiLostSignature(targetConnection.label, answer.status, answer.body) : undefined;
                  return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body), ...(refusedDialect === undefined ? {} : { message: refusedDialect }) };
                }
                const chat = nativeMessages ? anthropicToChatCompletion(answer.body, model) : geminiToChatCompletion(answer.body, model, usageKey, oneCall);
                const stream = chat === undefined ? undefined : chatCompletionToSse(chat, path !== "/v1/chat/completions" || harnessAsksUsage);
                if (chat === undefined || stream === undefined) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                if (geminiAnswer !== undefined) return answerGemini(stream, answerProviderRequestId, answerUsage);
                if (asked.stream === true) {
                  const body = path === "/v1/chat/completions" ? stream : path === "/v1/messages" ? chatToMessages(stream, asked) : chatToResponses(stream, asked);
                  response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
                  output.emit(Buffer.from(body), () => response.write(body));
                  output.finishStream("text/event-stream");
                  witness?.saw(token, "model", model);
                  return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
                }
                const value = path === "/v1/chat/completions" ? chat : path === "/v1/messages" ? chatToMessage(stream, asked) : chatToResponse(stream, asked);
                if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              }
              if (compatibility) {
                let answer = await forward(call, token, principal, stop, undefined, true, assertDispatchable);
                const retry = withoutStreamUsage(answer.status, answer.body);
                if (retry !== undefined) { answer = await forward(retry, token, principal, stop, undefined, true, assertDispatchable); usageRetried = true; }
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                const conversion: ModelConversionState = { done: false, succeeded: false, failed: false };
                const chatBody = codexCompatibility ? responsesToChatCompletions(answer.body, asked, conversion, !codexChatCompatibility || harnessAsksUsage) : answer.body;
                // The converter's bounded error is a controlled response, not a
                // successful model output. End this buffered call before
                // Catalogue's output observer or canary sees it.
                const rejected = (): ModelPhysicalResultV1 => { observedCodexFailure = conversion.failure; return { outcome: "provider_rejected", status: codexFailureStatus(conversion.failure), message: "The model did not answer.", retryAfterMs: answerRetryAfterMs ?? conversion.failure?.retryAfterMs, noEffectEvidence: codexFailureEvidence(targetConnection, conversion.failure), providerRequestId: answerProviderRequestId, usage: answerUsage }; };
                const converted = (): boolean => conversion.done && conversion.succeeded && !conversion.failed;
                if (codexCompatibility && !converted()) return rejected();
                if (geminiAnswer !== undefined) return answerGemini(chatBody, answerProviderRequestId, answerUsage);
                if (asked.stream === true) {
                  const body = codexChatCompatibility ? chatBody : codexMessagesCompatibility ? chatToMessages(chatBody, asked) : path === "/v1/messages" ? chatToMessages(chatBody, asked) : chatToResponses(chatBody, asked, conversion);
                  const bytes = Buffer.from(body);
                  if ((path === "/v1/responses" || path === "/v1/responses/compact") && !converted()) return rejected();
                  response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
                  output.emit(bytes, () => response.write(bytes));
                  output.finishStream("text/event-stream");
                  witness?.saw(token, "model", model); rememberRefusal();
                  return { outcome: "completed", completion: "stream", providerRequestId: answerProviderRequestId, usage: answerUsage };
                }
                const value = codexChatCompatibility ? responsesToChatCompletion(answer.body, asked) : codexMessagesCompatibility ? chatToMessage(chatBody, asked) : path === "/v1/messages" ? chatToMessage(answer.body, asked) : chatToResponse(answer.body, asked);
                if (refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model); rememberRefusal();
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              }
              if (asked.stream === true) {
                  const rewriter = () => codexChatCompatibility ? createResponsesToChatCompletionsStreamRewriter(asked, harnessAsksUsage) : targetConnection.provider === "ollama" && hasAdditionalTools(asked) ? createOllamaAdditionalToolsStreamRewriter(asked) : undefined;
                  let rewrite = rewriter();
                  // Only the harness's own request decides this, so a retry or a connection known to refuse the field still hides usage the provider sends unasked; Catalogue still counts it.
                  const hideUsage = chatUpstream !== undefined && !harnessAsksUsage;
                  let relayed = await relayModelAnswer(forward, response, call, token, principal, stop, rewrite, false, output, assertDispatchable, hideUsage);
                  const retry = relayed.outputStarted ? undefined : withoutStreamUsage(relayed.status, relayed.body);
                  if (retry !== undefined) { rewrite = rewriter(); relayed = await relayModelAnswer(forward, response, retry, token, principal, stop, rewrite, false, output, assertDispatchable, hideUsage); usageRetried = true; }
                  if (relayed.status !== undefined && (relayed.status < 200 || relayed.status > 299)) return { outcome: "provider_rejected", status: relayed.status, retryAfterMs: relayed.retryAfterMs, providerRequestId: relayed.providerRequestId, usage: relayed.usage, noEffectEvidence: providerErrorCode(targetConnection, call.path, relayed.body?.toString("utf8") ?? "") };
                  if (relayed.completed && relayed.outputStarted && (rewrite === undefined || rewrite.succeeded())) { witness?.saw(token, "model", model); rememberRefusal(); return { outcome: "completed", completion: "stream", providerRequestId: relayed.providerRequestId, usage: relayed.usage }; }
                  return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: relayed.outputStarted, providerRequestId: relayed.providerRequestId, usage: relayed.usage };
                }
                const answer = await forward(call, token, principal, stop, undefined, false, assertDispatchable);
                const answerProviderRequestId = providerRequestId(answer.headers);
                const answerUsage = usageFromBody(answer.body);
                const answerRetryAfterMs = retryAfterMs(answer.headers);
                if (answer.status < 200 || answer.status > 299) return { outcome: "provider_rejected", status: answer.status, retryAfterMs: answerRetryAfterMs, providerRequestId: answerProviderRequestId, usage: answerUsage, noEffectEvidence: providerErrorCode(targetConnection, call.path, answer.body) };
                let value: ReturnType<typeof parseWireObject>;
                try { value = directCodexResponses ? completedCodexResponse(answer.body) : parseWireObject(JSON.parse(answer.body)); }
                catch { return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage }; }
                if (value === undefined || refuses(value)) return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                const canonical = canonicalJson(value);
                if (canonical === undefined) return { outcome: "effect_unknown", reason: "process_crash", outputStarted: false, providerRequestId: answerProviderRequestId, usage: answerUsage };
                output.completeJson(canonical);
                witness?.saw(token, "model", model);
                return { outcome: "completed", completion: "json", providerRequestId: answerProviderRequestId, usage: answerUsage };
              } catch (error) {
                if (error instanceof OutboundTransportError) return error.dispatch === "not_sent" ? { outcome: "proved_not_dispatched", reason: "transport_not_sent", ...(error.phase === undefined || error.code === "stopped" ? {} : { message: `Connect could not reach ${targetConnection.label}. Check the network connection.` }) } : { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
                if (error instanceof ModelDispatchabilityError) return { outcome: "proved_not_dispatched", reason: error.reason };
                if (error instanceof EndpointRefusal && error.kind === "unsupported_model_dialect") refusedDialect = error.plain;
                if (error instanceof EndpointRefusal && error.dispatch === "not_sent") return { outcome: "proved_not_dispatched", reason: error.kind === "invalid_grant" ? "authority_changed_before_send" : error.kind === "credential_unavailable" || error.kind === "subscription_unavailable" ? "credential_unavailable_before_send" : error.kind === "unsupported_model_dialect" ? "unsupported_dialect_before_send" : "unsafe_endpoint_before_send", message: error.plain };
                return { outcome: "effect_unknown", reason: "connection_lost", outputStarted: false };
              } finally { carrying -= 1; }
            },
          };
          const outcome = await modelDelivery.deliver(delivery);
          if (asked.stream === true && response.headersSent && !response.writableEnded) {
            if (outcome.status === "completed") response.end();
            else response.destroy();
          }
          if (outcome.status === "completed" && !response.headersSent) {
            if (outcome.output.kind === "inline_json") sendRaw(response, 200, outcome.output.canonicalJson);
            else sendArtifact(response, artifacts, outcome.output.artifactId, outcome.output.sha256, outcome.output.size);
          } else if (outcome.status === "failed" && !response.headersSent && refusedDialect !== undefined) send(response, 400, failure(refusedDialect, "unsupported_model_dialect"));
          else if (outcome.status === "failed" && !response.headersSent) {
            const settled = currentModelAttempt(database, outcome.invocationId);
            const status = settled?.providerStatus ?? 503;
            const retry = settled?.providerRetryAfterMs;
            const observed = observedCodexFailure;
            const body = JSON.stringify(observed === undefined ? failure(outcome.message, outcome.reason) : { error: { message: observed.message, type: observed.type, ...(observed.code === undefined ? {} : { code: observed.code }), ...(retry === undefined ? {} : { retry_after_ms: retry }) } });
            if (retry === undefined) response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
            else response.writeHead(status, { ...headers, "retry-after": String(Math.ceil(retry / 1000)), "content-length": Buffer.byteLength(body) });
            response.end(body);
          }
          else if (outcome.status === "effect_unknown" && !response.headersSent) send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
        } else if (connection !== undefined) {
          let call: UpstreamCallV1;
          if (geminiCall !== undefined) call = { connection, requestPath: path, ...geminiNativeUpstream(geminiCall, countModel, asked), carried: {}, anthropic: false };
          else if (connection.wireProfile === "gemini_api") {
            let geminiRequest: WireObject;
            try { geminiRequest = chatToGemini(messagesToChat(asked), `${connection.connectionId}:${connection.generation}`); } catch (error) { send(response, 400, failure(`The Gemini connection ${connection.label} cannot count ${error instanceof GeminiDialectRefusal ? error.message : "this request"}.`, "unsupported_model_dialect")); response.off("close", halt); return; }
            // countTokens takes a system instruction and tools only inside a whole generateContent request.
            call = { connection, requestPath: path, path: `/models/${encodeURIComponent(countModel)}:countTokens`, search: "", body: JSON.stringify({ generateContentRequest: { model: `models/${countModel}`, ...geminiRequest } }), carried: {}, anthropic: false };
          } else {
            call = { connection, requestPath: path, path: upstreamPath, search: askedUrl.search, body: JSON.stringify({ ...asked, model: countModel }), carried: carriedFrom(request), anthropic: anthropicDialect(path) };
          }
          try {
            const answer = await forward(call, token, principal, stop);
            if (answer.status < 200 || answer.status > 299) send(response, answer.status, failure("The model upstream rejected the request.", "upstream_rejected"));
            else if (connection.wireProfile !== "gemini_api" || geminiCall !== undefined) sendRaw(response, answer.status, answer.body);
            else {
              const total = geminiTokenCount(answer.body);
              if (total === undefined) send(response, 502, failure("The model answered with an invalid token count.", "upstream_unavailable"));
              else sendRaw(response, answer.status, JSON.stringify({ input_tokens: total }));
            }
          } catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind)); else send(response, 502, failure("The model did not answer.", "upstream_unavailable")); }
        }
        response.off("close", halt);
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch((error) => { if (!response.headersSent) send(response, error instanceof ModelInvocationConflictError ? 409 : 500, failure(error instanceof ModelInvocationConflictError ? "That idempotency key was already used for different model input." : "Connect could not answer that.", error instanceof ModelInvocationConflictError ? "invocation_conflict" : "internal")); else if (!response.writableEnded) response.destroy(); });
  });
  server.headersTimeout = 10_000;
  // Loopback, one owner, a handful of agents. A caller opening more sockets
  // than this is not doing work this endpoint exists for.
  server.maxConnections = 128;
  server.requestTimeout = upstreamTimeoutMs + 20_000;
  server.maxHeadersCount = 64;
  // The address an agent was attached to comes first, so a restart leaves every
  // attached agent talking to the same place. A free port is the fallback, not
  // the habit.
  const record = rememberedPort(addressFile);
  const wanted = record.kind === "port" ? record.port : connectEnvironment.harnessPort();
  const kept = wanted !== undefined && await bindLoopback(server, wanted);
  const giveBack = async (): Promise<void> => { await new Promise<void>((resolve) => server.close(() => resolve())); };
  // Another program holds the address attached harnesses name. Connect serves on a free one, and
  // each of those harnesses shows Repair, which writes the new address into its file.
  const stranded = !kept && liveAttachments(database).some((row) => row.agentId !== enclavisChatAgentId);
  if (!kept && !(await bindLoopback(server, 0))) throw new Error("connectd could not open the harness model endpoint");
  const address = server.address();
  if (address === null || typeof address === "string") { await giveBack(); throw new Error("connectd could not open the harness model endpoint"); }
  try {
    rememberPort(addressFile, address.port);
  } catch (error) {
    // An address that cannot be written down is an address no later start will
    // ask for, so every agent attached from now on would be cut off by the next
    // restart without a word. The socket is given back instead of served on.
    await giveBack();
    throw error;
  }
  origin = `http://127.0.0.1:${address.port}`;
  return {
    origin,
    // Moved means an agent attached before now names an address this daemon is
    // not at. A record it cannot read counts the same as one naming another
    // port: neither can be shown to match the address now being served.
    moved: stranded || record.kind === "lost" || (wanted !== undefined && address.port !== wanted),
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close((error) => (error ? reject(error) : resolve())); }),
  };
};
