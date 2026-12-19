import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { findLiveAttachment, type AttachmentRow } from "../persistence/attachment-store.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";
import { endHeldCall, heldCallsSince } from "../persistence/held-call-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { markConnectionCheck } from "../persistence/invocation-store.js";
import { askToConnect, harnessWhoami } from "../persistence/tool-scope-store.js";
import { recordFeedback } from "../persistence/agent-feedback-store.js";
import { codeSurfaceOn } from "../../catalogue/trust-gates.js";
import { inProject, type Catalogue } from "../../catalogue/index.js";
import { agentDisplayName, connectCheckAddress } from "./agent-adapter.js";
import { issueArtifactTicket } from "./artifact-delivery.js";
import { answerMcpMessage, mcpSessionOf, negotiatedVersion, newMcpSession, type McpAnswer } from "./mcp-resource.js";
import { showsApps } from "./mcp-app-screen.js";
import { createElicitationBroker } from "./mcp-elicitation.js";
import { DEVICE_READS_ONLY, deviceReadsOnly, isPairedDevice } from "../persistence/paired-device-store.js";
import { HARNESS_HOLD_MS, HARNESS_STOPPED_TEXT, KEEPALIVE_MS, OPENCODE_HOLD_MS, waitForOwner } from "./approval-wait.js";
import { agentMayAnswer, answerAsAgent } from "./agent-approval.js";
import { externalMcpDisplayName, isExternalMcpAttachment } from "./external-mcp-client.js";
import { isWireArray, isWireObject, type WireObject, type WireValue } from "./wire-value.js";
import { shownToolsFolder } from "../../catalogue/tools-folder.js";
import {
  EndpointRefusal,
  invocationOutcomeClass,
  asks,
  toolNamed,
  refuses,
  headers,
  send,
  readBody,
  retryLater,
  type AuthenticatedPrincipal,
  type ModelEndpointOptions,
} from "./model-endpoint-primitives.js";

/** One MCP message that has passed the door: its caller is known and still current. */
export interface McpCallV1 {
  readonly request: IncomingMessage;
  readonly response: ServerResponse;
  readonly principal: AuthenticatedPrincipal;
  readonly attachment: AttachmentRow | undefined;
  readonly token: string | undefined;
  readonly watchedStagingCredential: boolean;
  readonly stopped: { readonly text: string; readonly code: string } | undefined;
  /** The harness asked, with ?tools=listed on its address, for each tool it may call listed as its own MCP tool. */
  readonly listed: boolean;
}

/** An attach check keeps Connect's full surface unlisted, since it calls invoke with the staged credential or with the pass the canary watches. */
const checking = ({ attachment, watchedStagingCredential }: McpCallV1): boolean => attachment?.lifecycleState === "staging" || watchedStagingCredential;

/** An invoke call that names Connect's own check by every field of its address. */
const asksConnectCheck = (message: unknown): boolean => {
  if (!asks(message, "tools/call") || toolNamed(message) !== "invoke") return false;
  const address = (message as { params?: { arguments?: { address?: WireValue } } }).params?.arguments?.address;
  return isWireObject(address) && Object.keys(address).length === Object.keys(connectCheckAddress).length
    && Object.entries(connectCheckAddress).every(([key, value]) => address[key] === value);
};

type McpDoorOptions = Pick<ModelEndpointOptions, "database" | "catalogue" | "artifacts" | "witness" | "observeExternalMcpHandshake"> & {
  readonly origin: () => string;
};

export const createMcpDoor = ({ database, catalogue: everywhere, artifacts, witness, observeExternalMcpHandshake, origin }: McpDoorOptions) => {
  const elicitations = createElicitationBroker();
  // Tool requests still open, by caller and MCP request id, so a cancellation notice can name one.
  const openRequests = new Map<string, { readonly attachmentId: string; readonly since: string; stopped: boolean; controller: AbortController; projectRead: boolean }>();
  // A caller's project comes only from the pass Connect issued to `enclavis-connect run`, never from what the request says.
  const projectView = (principal: McpCallV1["principal"]): Catalogue => inProject(everywhere, principal.kind === "grant" ? principal.projectId : undefined);

  // Code mode unless the person turned it off for this harness. Off, every tool is listed, with the tools folder named beside it.
  const codeOnly = (call: McpCallV1): boolean => !checking(call) && codeSurfaceOn(database, { agentId: call.principal.agentId });
  const listing = (call: McpCallV1): boolean => call.listed || !checking(call) && !codeOnly(call);

  const answerPost = async (call: McpCallV1): Promise<void> => {
    const { request, response, principal, attachment, token, watchedStagingCredential, stopped } = call;
    const catalogue = projectView(principal);
    let message: unknown;
    try { message = JSON.parse(await readBody(request, response)) as unknown; }
    catch (error) {
      if (error instanceof EndpointRefusal && error.status === 503) {
        send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: error.plain } }, retryLater(error.status));
        return;
      }
      const unread = error instanceof EndpointRefusal
        ? "Connect accepts a message of at most 1 MiB. Send more in parts: save_tool or artifact_create with stage: true for each part, then once without stage."
        : "Connect could not read that message.";
      send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: unread } });
      return;
    }
    // The pass is read again now the body is here. A request may be sent
    // slowly enough that the pass it arrived with has since ended, and work
    // done after that is work nobody authorized.
    if (!principal.isCurrent()) {
      send(response, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This request's Connect authority ended before its message arrived." } });
      return;
    }
    // A grant speaks for its agent's live attachment; that attachment's Toolkit and scopes decide what it reaches.
    const callerAttachment = principal.kind === "attachment" ? attachment : (principal.agentId === undefined ? undefined : findLiveAttachment(database, principal.agentId));
    const toolsFolder = callerAttachment === undefined ? undefined : shownToolsFolder(callerAttachment.attachmentId);
    const whoami = async () => ({ ...harnessWhoami(
      database,
      principal.agentId,
      (principal.agentId === undefined ? undefined : agentDisplayName(principal.agentId) ?? signedInAppName(database, principal.agentId))
        ?? externalMcpDisplayName,
      new Set((await catalogue.reach?.(callerAttachment?.attachmentId ?? "local-agent", true) ?? []).map((item) => item.connectionId)),
    ), ...toolsFolder === undefined ? {} : { toolsFolder } });
    // whoami reads and runs nothing, so it answers while paused too: the pause is part of its answer. ask_to_connect only hands back a link, and feedback only keeps a note for the owner.
    if (asks(message, "tools/call") && (toolNamed(message) === "whoami" || toolNamed(message) === "ask_to_connect" || toolNamed(message) === "feedback")) {
      const asked = toolNamed(message) !== "whoami" && deviceReadsOnly(database, principal.agentId) ? { ok: false as const, text: DEVICE_READS_ONLY }
        : toolNamed(message) === "ask_to_connect"
        ? askToConnect(database, principal.agentId, (message as { params?: { arguments?: { service?: unknown } } }).params?.arguments?.service)
        : toolNamed(message) === "feedback" ? recordFeedback(database, principal.agentId, (message as { params?: { arguments?: unknown } }).params?.arguments)
        : undefined;
      const answer = asked === undefined
        ? await whoami()
        : asked.ok ? ("link" in asked ? { link: asked.link, next: asked.text } : { kept: true, next: asked.text }) : undefined;
      send(response, 200, {
        jsonrpc: "2.0",
        id: (message as { id?: unknown }).id ?? null,
        result: {
          content: [{ type: "text", text: answer === undefined ? asked!.text : JSON.stringify(answer) }],
          ...(answer === undefined ? {} : { structuredContent: answer }),
          isError: answer === undefined,
        },
      });
      return;
    }
    // Every answer names the version this session speaks: the one initialize settled on, which the harness then sends back.
    const version = negotiatedVersion(asks(message, "initialize")
      ? (message as { params?: { protocolVersion?: unknown } }).params?.protocolVersion
      : request.headers["mcp-protocol-version"]);
    const principalKey = principal.kind === "attachment"
      ? `attachment:${principal.attachmentId}:${principal.generation}`
      : principal.kind === "token" ? `token:${principal.tokenId}` : `grant:${createHash("sha256").update(token ?? "").digest("hex")}`;
    // The harness took back a request: its waiting approval or held send ends; a call already sent upstream runs on.
    if (asks(message, "notifications/cancelled")) {
      const open = openRequests.get(`${principalKey}\n${JSON.stringify((message as { params?: { requestId?: unknown } }).params?.requestId ?? null)}`);
      if (open !== undefined) {
        open.stopped = true;
        open.controller.abort();
        const ended = open.projectRead ? [] : heldCallsSince(database, open.attachmentId, open.since)
          .filter((invocationId) => endHeldCall(database, invocationId, "cancelled", HARNESS_STOPPED_TEXT, new Date().toISOString()));
        if (ended.length > 0) projectionChanged(database);
      }
      response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 });
      response.end();
      return;
    }
    if (stopped !== undefined && !asks(message, "initialize") && !asks(message, "server/discover") && !asks(message, "notifications/initialized")
      && !asks(message, "tools/list") && !asks(message, "ping")) {
      const stoppedId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
      send(response, 403, { jsonrpc: "2.0", id: stoppedId, error: { code: -32003, message: stopped.text, data: { reason: stopped.code } } });
      return;
    }
    if (elicitations.settles(principalKey, message)) {
      response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 });
      response.end();
      return;
    }
    elicitations.observe(principalKey, message, principal.isCurrent);
    if (attachment?.lifecycleState === "staging" && isExternalMcpAttachment(attachment)
      && !asks(message, "initialize") && !asks(message, "server/discover") && !asks(message, "notifications/initialized") && !asks(message, "tools/list")) {
      const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
      send(response, 403, {
        jsonrpc: "2.0",
        id: errorId,
        error: { code: -32003, message: "Complete this MCP app's initialization and tools/list handshake before calling tools." },
      });
      return;
    }
    const stream = elicitations.open(principalKey, request, response, headers, version, principal.budgetMs);
    let gone = false;
    const controller = new AbortController();
    response.once("close", () => { gone = true; controller.abort(); });
    if (response.destroyed) controller.abort();
    const requestKey = typeof message === "object" && message !== null && "id" in message
      ? `${principalKey}\n${JSON.stringify((message as { id?: unknown }).id ?? null)}`
      : undefined;
    const open = { attachmentId: "", since: new Date().toISOString(), stopped: false, controller, projectRead: ["project_status", "project_inbox", "wait_project_status", "wait_project_inbox"].includes(toolNamed(message) ?? "") };
    // OpenCode waits on a held call that sends progress, so it holds until the owner answers; any other harness hears back at HARNESS_HOLD_MS.
    const progressToken = (message as { params?: { _meta?: { progressToken?: unknown } } } | null)?.params?._meta?.progressToken;
    const keepalive = principal.agentId === "opencode" && stream.streams && (typeof progressToken === "string" || typeof progressToken === "number") ? progressToken : undefined;
    const holdUntil = Date.now() + (keepalive === undefined ? HARNESS_HOLD_MS : OPENCODE_HOLD_MS);
    let answer: McpAnswer;
    let completedInvocation = false;
    let invocationOutcome: string | undefined;
    try {
      // Every agent at this address is one caller for now. Telling them
      // apart is the attachment's job, and no part of a pass belongs in a
      // call's stored identity. What is left of that pass is the time the
      // call has: authority ends when the pass does.
      if (principal.kind === "attachment" && callerAttachment?.credentialToolKey !== "invoke") {
        send(response, 403, { jsonrpc: "2.0", id: null, error: { code: -32003, message: "This attachment is not authorised for MCP tools." } });
        return;
      }
      // The grant owner is the endpoint's authenticated agent identity. Use
      // its current durable attachment for Toolkit policy resolution; the
      // old literal was only a pre-Toolkit compatibility fallback.
      open.attachmentId = callerAttachment?.attachmentId ?? "local-agent";
      if (requestKey !== undefined) openRequests.set(requestKey, open);
      // A harness check calls Connect's own check through invoke. Connect answers it here, on a pass a check watches only.
      const check = watchedStagingCredential && asksConnectCheck(message) ? await whoami() : undefined;
      if (check !== undefined) completedInvocation = true;
      answer = check !== undefined
        ? { status: 200, value: { jsonrpc: "2.0", id: (message as { id?: unknown }).id ?? null, result: { content: [{ type: "text", text: JSON.stringify(check) }], structuredContent: check, isError: false } } }
        : await answerMcpMessage(
        catalogue,
        callerAttachment?.attachmentId ?? "local-agent",
        message,
        principal.budgetMs,
        (artifactId) => {
          const ticket = issueArtifactTicket(artifacts, artifactId, principal.isCurrent, principal.budgetMs);
          return ticket === undefined ? `${origin()}/artifacts/${artifactId}` : `${origin()}/artifacts/${artifactId}/${ticket}`;
        },
        artifacts,
        () => { completedInvocation = true; },
        (outcome) => {
          invocationOutcome = invocationOutcomeClass(outcome);
          if (watchedStagingCredential) markConnectionCheck(database, outcome.invocationId);
        },
        stream.elicit,
        async (outcome, decision) => {
          const waiting = outcome.status === "continuation" && outcome.continuationKind === "approval" && outcome.authorityId !== "enclavis" ? outcome : undefined;
          // A paired device is away from the Connect window, so it hears that its call waits there.
          if (isPairedDevice(principal.agentId) && waiting !== undefined) stream.say("This call waits for your approval in Connect on your Mac.");
          // Only where the owner turned it on, and only for a plain change: the model's own answer through resume, or the
          // client's elicitation reply. Text in a tool result or a model message never reaches here. The Connect window still answers too.
          if (waiting !== undefined && decision !== undefined) await answerAsAgent(database, everywhere, waiting, principal.agentId, decision, "model");
          else if (waiting !== undefined && stream.elicit !== undefined && agentMayAnswer(database, waiting.invocationId, principal.agentId, "harness")) {
            void stream.elicit(`${waiting.prompt}\nYour answer here counts as your approval in Enclavis Connect.`, { type: "object", properties: { allow: { type: "boolean", title: "Allow this call" } }, required: ["allow"] })
              .then((reply) => reply?.action === "decline" || reply?.action === "accept" && typeof reply.content.allow === "boolean"
                ? answerAsAgent(database, everywhere, waiting, principal.agentId, reply.action === "accept" && reply.content.allow === true ? "approve" : "deny", "harness")
                : false)
              .catch(() => false);
          }
          let beats = 0;
          const beat = keepalive === undefined ? undefined : setInterval(() => stream.progress(keepalive, beats += 1, "Waiting for the owner's answer in Connect."), KEEPALIVE_MS);
          try { return await waitForOwner(database, outcome, principal.budgetMs, () => gone, () => open.stopped, holdUntil); }
          finally { clearInterval(beat); }
        },
        mcpSessionOf(request.headers["mcp-session-id"]),
        codeOnly(call) ? "code" : "full",
        listing(call),
        principal.agentId,
        principal.kind === "grant" ? principal.runId : undefined,
        controller.signal,
      );
    } catch {
      // A malformed source result or a local implementation fault must not
      // tear down the HTTP request.  Agents receive one valid JSON-RPC
      // internal error and can safely decide whether to retry.
      const errorId = typeof message === "object" && message !== null && "id" in message ? (message as { id?: unknown }).id ?? null : null;
      answer = { status: 200, value: { jsonrpc: "2.0", id: errorId, error: { code: -32603, message: "Connect could not complete this tool operation." } } };
    } finally {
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
      const canaryStage = asks(message, "initialize")
        ? "initialize"
        : asks(message, "tools/list") ? "tools_list" : asks(message, "tools/call") ? "tools_call" : "other";
      const advertisedInvoke = canaryStage === "tools_list" && tools.some((tool) => isWireObject(tool) && tool.name === "invoke");
      const failureClass = canaryStage !== "tools_call"
        ? answered ? "none" : "refused"
        : completedInvocation ? "none" : answered ? "incomplete" : "refused";
      console.error(JSON.stringify({
        event: "agent_canary_mcp_stage",
        agentId: attachment.agentId,
        canaryStage,
        authenticated: true,
        answered,
        advertisedInvoke,
        toolName: calledTool,
        completedInvocation,
        responseStatus: answer.status,
        failureClass,
        invocationOutcome,
      }));
      const externalStage = canaryStage === "initialize" && answered
        ? "initialize"
        : canaryStage === "tools_list" && answered && advertisedInvoke ? "tools_list" : undefined;
      if (externalStage !== undefined && isExternalMcpAttachment(attachment) && observeExternalMcpHandshake !== undefined) {
        try { await observeExternalMcpHandshake(attachment.attachmentId, attachment.generation, externalStage); }
        catch { console.error(JSON.stringify({ event: "external_mcp_handshake_settlement_failed", generation: attachment.generation, stage: externalStage })); }
      }
    }
    if (answered && completedInvocation && calledTool === "invoke") witness?.saw(token, "tool", calledTool);
    if (stream.finish(answer.value)) return;
    if (answer.value === undefined) { response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 }); response.end(); return; }
    const body = JSON.stringify(answer.value);
    response.writeHead(answer.status, { ...headers, "mcp-protocol-version": version, ...(asks(message, "initialize") ? { "mcp-session-id": `${newMcpSession()}${showsApps((message as { params?: Record<string, unknown> }).params ?? {}) ? ".ui" : ""}` } : {}), "content-length": Buffer.byteLength(body) });
    response.end(body);
    return;
  };

  // Every answer here comes back on the call that asked for it. A client
  // that opens a stream to wait for messages Connect never sends is told
  // so, in the words its protocol uses, rather than told there is nothing
  // at this address.
  const refuseStream = (request: IncomingMessage, response: ServerResponse): void => {
    const body = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect answers on the request that asked. It holds no stream open." } });
    response.writeHead(405, { ...headers, allow: "POST", "mcp-protocol-version": negotiatedVersion(request.headers["mcp-protocol-version"]), "content-length": Buffer.byteLength(body) });
    response.end(body);
    return;
  };

  /*
   * The stream a listing harness opens with GET, where Connect says
   * notifications/tools/list_changed when the tools it may call change: a
   * source connected or removed, a Toolkit or trust rule changed. It ends
   * with the pass the harness opened it with; the harness opens it again.
   */
  const holdStream = async (call: McpCallV1): Promise<void> => {
    const { request, response, principal, attachment, stopped } = call;
    const catalogue = projectView(principal);
    const callerAttachment = principal.kind === "attachment" ? attachment : (principal.agentId === undefined ? undefined : findLiveAttachment(database, principal.agentId));
    if (!listing(call) || stopped !== undefined || !String(request.headers.accept ?? "").includes("text/event-stream") || (principal.kind === "attachment" && callerAttachment?.credentialToolKey !== "invoke")) { refuseStream(request, response); return; }
    const attachmentId = callerAttachment?.attachmentId ?? "local-agent";
    const toolsNow = async (): Promise<string | undefined> => {
      const hash = createHash("sha256");
      let cursor: string | undefined;
      do {
        const page = await catalogue.search({ attachmentId, resourceKind: "tool", ...(cursor === undefined ? {} : { cursor }) });
        if (page.status === "catalogue_changed") return undefined;
        for (const item of page.items) hash.update(JSON.stringify([item.path, item.label, item.description]));
        cursor = page.nextCursor ?? undefined;
      } while (cursor !== undefined);
      return hash.digest("hex");
    };
    let last = await toolsNow();
    response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff", "mcp-protocol-version": negotiatedVersion(request.headers["mcp-protocol-version"]) });
    response.write(": open\n\n");
    // ponytail: each open stream reads the tool list every 15 s; hook projection changes if many harnesses hold one.
    const tick = setInterval(() => void (async () => {
      if (!principal.isCurrent()) { end(); return; }
      const now = await toolsNow().catch(() => undefined);
      if (now === undefined || now === last || response.writableEnded) return;
      last = now;
      response.write(`event: message\ndata: ${JSON.stringify({ jsonrpc: "2.0", method: "notifications/tools/list_changed" })}\n\n`);
    })(), 15_000);
    const ending = setTimeout(() => end(), principal.budgetMs);
    const end = (): void => { clearInterval(tick); clearTimeout(ending); if (!response.writableEnded) response.end(); };
    response.once("close", end);
  };

  return { answerPost, refuseStream, holdStream };
};
