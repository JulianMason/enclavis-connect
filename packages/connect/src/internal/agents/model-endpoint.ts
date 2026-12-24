import { createServer, type Server } from "node:http";
import { listCatalogueModels } from "../persistence/model-connection-store.js";
import { readProviderLimits } from "../persistence/provider-limit-store.js";
import type { ProviderLimitsV1 } from "../../contracts/usage-types.js";
import { catalogueRouteId, modelRouteFor, modelSwitchedOffText } from "../persistence/model-switch-store.js";
import { attachmentStaysCurrent, liveAttachments } from "../persistence/attachment-store.js";
import { availableIn } from "../persistence/project-store.js";
import { DELEGATION_AGENT, harnessTokenStaysCurrent, resolveHarnessToken, resolveModelDelegation, touchHarnessToken } from "../persistence/harness-token-store.js";
import { readUntilAuthorityWrite } from "../persistence/authority-reads.js";
import { attachmentRepairRequired } from "../persistence/attachment-repair-store.js";
import { agentDisplayName } from "./agent-adapter.js";
import { resolveCurrentAttachmentCredential } from "./attachment-credentials.js";
import { deliverArtifact, redeemArtifactTicket } from "./artifact-delivery.js";
import { parseWireObject } from "./wire-value.js";
import { geminiNativeCall } from "./gemini-native.js";
import { normalizeModelRequest } from "./model-contract.js"; import { geminiToChatRequest } from "./gemini-inbound.js";
import { ModelInvocationConflictError } from "../../catalogue/model-delivery.js";
import { externalMcpScopedPath, isExternalMcpAttachment } from "./external-mcp-client.js";
import { receiveWebhook } from "../../catalogue/webhook-trigger.js";
import { answerSignIn, signInChallenge } from "./oauth-server.js";

import { modelCards } from "./model-endpoint-cards.js";
import { createHostedModelRelay } from "./model-endpoint-hosted.js";
import { connectPaused, isHeld, PAUSED_TEXT } from "../persistence/connect-hold-store.js";
import { enclavisChatAgentId } from "./enclavis-chat-caller.js";
import { EndpointRefusal, claudeLocalModelAlias, toolPath, maximumRequestBytes, doorRequestTimeoutMs, send, failure, bearer, readBody, readBytes, retryLater, refuse, relayedPaths, type AuthenticatedPrincipal, type ModelEndpoint, type ModelEndpointOptions } from "./model-endpoint-primitives.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { bindLoopback, rememberedPort, rememberPort } from "./loopback-address.js";
import { createMcpDoor } from "./model-endpoint-mcp.js";
import { answerRoom } from "./room-mcp.js";
import { createModelCall } from "./model-call.js";
import { readModelForm, type ModelFormV1 } from "./model-form.js";
import { createUpstreamForward } from "./model-upstream.js";
import { answerResponsesSocket } from "./model-endpoint-websocket.js";
import { answerRealtimeSocket, realtimeBridge } from "./model-endpoint-realtime.js";
import { answerInteraction } from "./gemini-interactions.js";
import { noteRefusal, noteWorked, oldPassOwner } from "./refusal-watch.js";

export const startModelEndpoint = async ({ database, credentials, oauth, grants, catalogue, enclavis, modelDelivery, artifacts, witness, addressFile, isAgentCurrent, observeExternalMcpHandshake }: ModelEndpointOptions): Promise<ModelEndpoint> => {
  let origin = "";
  const { hostedModels, hostedModelNamed, relayHostedModel } = createHostedModelRelay(enclavis, witness);
  const mcp = createMcpDoor({ database, catalogue, artifacts, witness, observeExternalMcpHandshake, origin: () => origin });

  const forward = createUpstreamForward({ database, credentials, oauth, grants });
  const modelCall = createModelCall({ database, grants, modelDelivery, artifacts, witness, forward, relayHostedModel });

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, async (request, response) => {
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const askedUrl = new URL(request.url ?? "/", origin);
      const path = askedUrl.pathname;
      const token = bearer(request);
      const room = grants.roomOf(token);
      if (room || path === `${toolPath}/room`) {
        if (!room || path !== `${toolPath}/room` || !enclavis) {
          send(response, 403, failure("Room launches require the authorized conversation channel.", "invalid_scope"));
          return;
        }
        await answerRoom(request, response, room.bindingId, enclavis.requestRoom, () => grants.roomOf(token) === room &&
          !connectPaused(database) && !isHeld(database, "harness", room.agentId));
        return;
      }
      const scopedToolkitMatch = /^\/mcp\/toolkits\/([A-Za-z0-9_-]{1,128})$/.exec(path);
      const scopedToolkitId = scopedToolkitMatch?.[1];
      const isMcpRequest = path === toolPath || scopedToolkitId !== undefined;
      const listed = isMcpRequest && askedUrl.searchParams.get("tools") === "listed";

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
      if (webhook !== null) {
        if (request.method !== "POST") { send(response, 405, { message: "Send a POST." }); return; }
        const body = await readBody(request, response).catch((error: unknown) => error instanceof EndpointRefusal && error.status === 503 ? error : undefined);
        if (typeof body !== "string") { send(response, body === undefined ? 413 : 503, { message: body?.plain ?? "Send a JSON body of at most 64 KiB." }, retryLater(body?.status ?? 413)); return; }
        const answer = await receiveWebhook(database, credentials, webhook[1]!, request.headers, body);
        send(response, answer.status, { message: answer.message });
        return;
      }
      const ticketedArtifact = /^\/artifacts\/([0-9a-f-]{36})\/([A-Za-z0-9_-]{43})$/.exec(path);
      if (ticketedArtifact !== null && request.method === "GET") {
        if (!redeemArtifactTicket(ticketedArtifact[2], ticketedArtifact[1], artifacts)) { send(response, 401, failure("This artifact link is invalid or expired.", "invalid_grant")); return; }
        deliverArtifact(response, artifacts, ticketedArtifact[1]);
        return;
      }
      const watchedStagingCredential = token !== undefined && witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token);
      let attachment = token === undefined ? undefined : await resolveCurrentAttachmentCredential(database, credentials, token, () => liveAttachments(database), true);
      if (attachment?.lifecycleState === "staging" && !isExternalMcpAttachment(attachment) && !watchedStagingCredential) attachment = undefined;
      // A settled attachment must still point at this endpoint. A staging
      // attachment is different: its exact credential is admitted only while
      // the canary witness watches it, so the current-route probe must not
      // veto the canary before the agent can prove that route.
      if (attachment?.lifecycleState === "attached" && !(await isAgentCurrent(attachment.agentId))) {
        const repairFirst = attachmentRepairRequired(database, attachment.attachmentId, attachment.generation);
        noteRefusal(database, attachment.agentId, "model_endpoint");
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
      // A model delegation the owner issued to another Connect. It is read again on every request and every stream check, so a revoke or its end holds at once.
      const delegated = attachment === undefined && named === undefined ? resolveModelDelegation(database, token) : undefined;
      if (delegated !== undefined) touchHarnessToken(database, delegated.tokenId);
      const delegationRead = delegated === undefined ? undefined : readUntilAuthorityWrite(database, () => resolveModelDelegation(database, token));
      const principal: AuthenticatedPrincipal | undefined = attachment === undefined
          ? delegated !== undefined ? { kind: "delegation", agentId: `${DELEGATION_AGENT}:${delegated.tokenId}`, tokenId: delegated.tokenId, models: delegated.models, budgetMs: Math.max(0, Math.min(300_000, delegated.expiresAt === null ? 300_000 : Date.parse(delegated.expiresAt) - Date.now())), isCurrent: () => { const current = delegationRead?.(); return current?.tokenId === delegated.tokenId && (current.expiresAt === null || current.expiresAt > new Date().toISOString()); } }
          : named !== undefined ? { kind: "token", agentId: named.agentId, tokenId: named.tokenId, budgetMs: Math.max(0, Math.min(300_000, named.expiresAt === null ? 300_000 : Date.parse(named.expiresAt) - Date.now())), isCurrent: harnessTokenStaysCurrent(database, token, named.tokenId) }
          : (grants.holds(token) ? { kind: "grant", agentId: grants.ownerOf(token), budgetMs: grants.remainingMs(token), isCurrent: () => grants.holds(token), projectId: grants.projectOf(token), runId: grants.runOf(token) } : undefined)
        : { kind: "attachment", agentId: attachment.agentId, attachmentId: attachment.attachmentId, generation: attachment.generation, budgetMs: 300_000, isCurrent: attachmentStaysCurrent(database, attachment.attachmentId, attachment.generation) };
      if (principal === undefined) {
        if (token !== undefined && witness !== undefined && typeof (witness as { isWatched?: unknown }).isWatched === "function" && (witness as import("./canary-witness.js").CanaryWitness).isWatched(token)) console.error(JSON.stringify({ event: "agent_canary_mcp_stage", agentId: "unknown", canaryStage: "authentication", authenticated: false, answered: false, failureClass: "invalid_grant" }));
        // A pass this harness held before its pass changed: a copy of it that was already running still sends it.
        const owner = token === undefined || watchedStagingCredential ? undefined : oldPassOwner(database, token);
        if (owner !== undefined) noteRefusal(database, owner, "model_endpoint");
        send(response, 401, failure("This request carried no live Connect grant.", "invalid_grant"), isMcpRequest ? { "www-authenticate": signInChallenge(origin) } : {});
        return;
      }
      // A call from the harness itself, not one of Connect's own checks, got in, so it uses Connect again.
      if (principal.kind === "attachment" && !watchedStagingCredential) noteWorked(principal.agentId);

      // A delegation reaches the model calls, the model list and those models' plan limits, and nothing else: no tools, no MCP, no artifacts, no control.
      if (principal.kind === "delegation" && !(request.method === "GET" && /^\/v1\/(?:models(?:\/[^/]+)?|limits)$/.test(path) || request.method === "POST" && relayedPaths[path] !== undefined)) { send(response, 403, failure("A model delegation reaches this Connect's models only.", "invalid_scope")); return; }
      if (principal.kind === "token" && !isMcpRequest) { refuse(response, "A harness token reaches Connect's tools only. Models stay with the harness's own attachment.", "invalid_scope"); return; }
      // While the owner has Connect paused, or has just detached this harness, it gets the reason and nothing else.
      const stopped = connectPaused(database) ? { text: PAUSED_TEXT, code: "connect_paused" } : principal.agentId !== undefined && isHeld(database, "harness", principal.agentId) ? { text: "This harness was detached from Connect.", code: "harness_detached" } : undefined;
      // Listing models runs nothing, and Codex drops the body of a refused model list, so a paused harness still lists them and hears the pause on its first real call.
      const listsModels = request.method === "GET" && (path === "/v1/models" || path === "/v1beta/models");
      if (stopped !== undefined && !isMcpRequest && !(listsModels && stopped.code === "connect_paused")) { refuse(response, stopped.text, stopped.code); return; }

      const artifact = /^\/artifacts\/([0-9a-f-]{36})$/.exec(path);
      if (artifact !== null && request.method === "GET") {
        deliverArtifact(response, artifacts, artifact[1]);
        return;
      }

      if (isMcpRequest && request.method === "POST") {
        await mcp.answerPost({ request, response, principal, attachment, token, watchedStagingCredential, stopped, listed });
        return;
      }

      if (isMcpRequest && request.method === "GET") {
        await mcp.holdStream({ request, response, principal, attachment, token, watchedStagingCredential, stopped, listed });
        return;
      }
      if (isMcpRequest && request.method === "DELETE") {
        mcp.refuseStream(request, response);
        return;
      }

      // A harness started in a project lists only the models available there; a call to another is refused in the call.
      const projectId = principal.kind === "grant" ? principal.projectId : undefined;
      const modelsHere = () => listCatalogueModels(database).filter((row) => {
        const way = modelRouteFor(database, row.operationKey);
        return availableIn(database, "model_connection", row.connectionId, projectId) && (typeof way !== "object" || way.routeId === catalogueRouteId || availableIn(database, "model_route", way.routeId, projectId));
      });
      const delegates = (model: string): boolean => principal.kind !== "delegation" || principal.models === null || principal.models.includes(model);
      const requestedModel = /^\/(?:v1\/|v1beta\/)?models\/([^/:]+)$/.exec(path);
      if (requestedModel !== null && request.method === "GET") {
        let modelId: string;
        try { modelId = decodeURIComponent(requestedModel[1]); } catch { refuse(response, "That model is not available through Connect.", "unknown_model"); return; }
        const hosted = await hostedModelNamed(modelId);
        if (hosted !== undefined && delegates(modelId)) { send(response, 200, { id: modelId, object: "model", owned_by: "enclavis", name: hosted.item.label }); return; }
        const model = modelsHere().find((entry) => entry.operationKey === modelId && delegates(entry.operationKey));
        if (model === undefined) { refuse(response, "That model is not available through Connect.", "unknown_model"); return; }
        send(response, 200, path.startsWith("/v1beta/") ? { name: `models/${model.operationKey}`, displayName: model.operationKey, supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"] } : { id: model.operationKey, object: "model", owned_by: "enclavis-connect", name: model.operationKey });
        return;
      }

      if (path === "/v1beta/models" && request.method === "GET") { send(response, 200, { models: [...new Set(modelsHere().map((row) => row.operationKey))].map((name) => ({ name: `models/${name}`, displayName: name, supportedGenerationMethods: ["generateContent", "streamGenerateContent", "countTokens"] })) }); return; }
      if (path === "/v1/models" && request.method === "GET") {
        const hosted = await hostedModels();
        const modelRows = [
          ...modelsHere().map((row) => ({ id: row.operationKey, label: row.operationKey, owner: "enclavis-connect" })),
          ...hosted.items.map((item) => ({ id: `enclavis/${item.address.operationKey}`, label: item.label, owner: "enclavis" })),
        ].filter((row) => delegates(row.id));
        const models = modelCards(modelRows);
        // Codex reads its catalogue from `models`; OpenAI-compatible clients
        // read `data`. Both name the same immutable local catalogue.
        send(response, 200, { object: "list", data: models, models });
        return;
      }

      // The plan limits Connect last recorded for the plans this caller's models run on, so a harness that reaches its
      // plan only through Connect can show them. No secret, address or account leaves here.
      if (path === "/v1/limits" && request.method === "GET") {
        const usable = new Set(modelsHere().filter((row) => delegates(row.operationKey)).map((row) => row.connectionId));
        const connections = readProviderLimits(database).flatMap(({ connectionId, provider, product, reading }) => product === undefined || !usable.has(connectionId) ? [] : [{
          connectionId, provider, product, ...(reading === undefined ? {} : { readAt: reading.readAt, source: reading.source, ...(reading.plan === undefined ? {} : { plan: reading.plan }) }), windows: reading?.windows ?? [],
        }]);
        send(response, 200, { schema: "ProviderLimitsV1", connections } satisfies ProviderLimitsV1);
        return;
      }

      const interaction = /^\/v1beta\/interactions\/([^/]+?)(\/cancel)?$/.exec(path);
      if (interaction !== null) {
        let id: string;
        try { id = decodeURIComponent(interaction[1]!); } catch { id = ""; }
        await answerInteraction({ database, forward, response, method: request.method ?? "", principal, token, id, cancel: interaction[2] !== undefined, search: askedUrl.searchParams });
        return;
      }
      const geminiCall = geminiNativeCall(path);
      const upstreamPath = relayedPaths[path] ?? (geminiCall === undefined ? undefined : path);
      if (upstreamPath !== undefined && request.method === "POST") {
        const run = principal.kind === "grant" && principal.agentId === "claude-code" ? principal.runId : undefined;
        const resume = run && grants.resumeOf(run);
        let asked: ReturnType<typeof parseWireObject>;
        let form: ModelFormV1 | undefined;
        const type = request.headers["content-type"] ?? "";
        try {
          if (/^multipart\/form-data\s*;/i.test(type) && (path === "/v1/audio/transcriptions" || path === "/v1/images/edits")) ({ asked, form } = await readModelForm(await readBytes(request, response, maximumRequestBytes), type) ?? {});
          else asked = parseWireObject(JSON.parse(await readBody(request, response, maximumRequestBytes)));
        } catch (error) { if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind), retryLater(error.status)); else send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        if (asked === undefined) { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        if (geminiCall !== undefined) asked = { ...asked, model: geminiCall.model, stream: geminiCall.method === "streamGenerateContent" };
        const normalized = geminiCall === undefined ? normalizeModelRequest(path, asked) : { model: geminiCall.model };
        if (normalized === undefined) { send(response, 400, failure("Name the model to use.", "invalid_request")); return; }
        // A project seat bypasses the attachment-token probe. Check the same route, then the pinned launch after the await.
        if (run && resume && resume.agent === "claude-code" && normalized.model === claudeLocalModelAlias) {
          const ids = request.headersDistinct["x-claude-code-session-id"];
          if ((path !== "/v1/messages" && path !== "/v1/messages/count_tokens") || ids?.length !== 1 || ids[0] !== resume.session
            || ["session-id", "session_id", "x-opencode-session"].some(name => request.headers[name] !== undefined)
            || !await isAgentCurrent(resume.agent) || grants.resumeModelOf(run) === undefined) {
            send(response, 401, failure("This Claude resume no longer matches its launch attachment.", "invalid_grant"));
            return;
          }
        }
        const realtime = path === "/v1/realtime" ? realtimeBridge(request) : undefined;
        if (path === "/v1/realtime" && realtime === undefined) { send(response, 400, failure("A realtime session runs over a websocket. Open one at /v1/realtime?model= with your model.", "invalid_request")); return; }
        await modelCall.answer({ request, response, principal, attachment, token, watchedStagingCredential, path, search: askedUrl.search, upstreamPath, geminiCall, asked, requestedModel: normalized.model, ...(form === undefined ? {} : { form }), ...(realtime === undefined ? {} : { realtime }) });
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch((error) => { if (!response.headersSent) send(response, error instanceof ModelInvocationConflictError ? 409 : 500, failure(error instanceof ModelInvocationConflictError ? "That idempotency key was already used for different model input." : "Connect could not answer that.", error instanceof ModelInvocationConflictError ? "invocation_conflict" : "internal")); else if (!response.writableEnded) response.destroy(); });
  });
  // A Responses websocket runs each turn as a POST to this same door, and a Realtime one is admitted by one; the socket only carries events.
  const sockets = new Set<import("node:stream").Duplex>();
  server.on("upgrade", (request, socket, head) => {
    if (grants.roomOf(bearer(request))) { socket.destroy(); return; }
    sockets.add(socket); socket.once("close", () => sockets.delete(socket));
    if (new URL(request.url ?? "/", origin).pathname === "/v1/realtime") answerRealtimeSocket(request, socket, head, origin);
    else answerResponsesSocket(request, socket, head, origin);
  });
  server.headersTimeout = 10_000;
  server.requestTimeout = doorRequestTimeoutMs;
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
    // A call cut off by the stop settles first, as a restart would settle it, so none is left dispatching.
    close: () => new Promise<void>((resolve, reject) => {
      try { modelCall.settleInFlight(); } finally { for (const socket of sockets) socket.destroy(); server.closeAllConnections(); server.close((error) => (error ? reject(error) : resolve())); }
    }),
  };
};
