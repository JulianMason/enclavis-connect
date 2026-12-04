import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { findLiveAttachment, type AttachmentRow } from "../persistence/attachment-store.js";
import { signedInAppName } from "../persistence/oauth-client-store.js";
import { endHeldCall, heldCallsSince } from "../persistence/held-call-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { markConnectionCheck } from "../persistence/invocation-store.js";
import { askToConnect, harnessWhoami } from "../persistence/tool-scope-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { agentDisplayName } from "./agent-adapter.js";
import { issueArtifactTicket } from "./artifact-delivery.js";
import { answerMcpMessage, mcpSessionOf, negotiatedVersion, newMcpSession, type McpAnswer } from "./mcp-resource.js";
import { createElicitationBroker } from "./mcp-elicitation.js";
import { HARNESS_STOPPED_TEXT, waitForOwner } from "./approval-wait.js";
import { externalMcpDisplayName, isExternalMcpAttachment } from "./external-mcp-client.js";
import { isWireArray, isWireObject, type WireObject } from "./wire-value.js";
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
}

type McpDoorOptions = Pick<ModelEndpointOptions, "database" | "catalogue" | "artifacts" | "witness" | "observeExternalMcpHandshake"> & {
  readonly origin: () => string;
};

export const createMcpDoor = ({ database, catalogue, artifacts, witness, observeExternalMcpHandshake, origin }: McpDoorOptions) => {
  /**
   * The owner's own name for each tool source.
   *
   * Read at the moment it is needed, never held, because the owner may connect
   * or end a source between one message and the next, and a held copy would
   * name a source that is gone or miss one that is there.
   */
  const sourceNames = (): ReadonlyMap<string, string> => new Map(listToolConnections(database).map((row) => [row.connectionId, row.label]));
  const elicitations = createElicitationBroker();
  // Tool requests still open, by caller and MCP request id, so a cancellation notice can name one.
  const openRequests = new Map<string, { readonly attachmentId: string; readonly since: string; stopped: boolean }>();

  const answerPost = async ({ request, response, principal, attachment, token, watchedStagingCredential, stopped }: McpCallV1): Promise<void> => {
    let message: unknown;
    try { message = JSON.parse(await readBody(request, response)) as unknown; }
    catch (error) {
      if (error instanceof EndpointRefusal && error.status === 503) {
        send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: error.plain } }, retryLater(error.status));
        return;
      }
      const unread = error instanceof EndpointRefusal
        ? "Connect accepts a message of at most 1 MiB. Send a larger tool in parts: save_tool with stage: true for each part, then once without stage."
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
    // whoami reads and runs nothing, so it answers while paused too: the pause is part of its answer. ask_to_connect only hands back a link.
    if (asks(message, "tools/call") && (toolNamed(message) === "whoami" || toolNamed(message) === "ask_to_connect")) {
      const asked = toolNamed(message) === "ask_to_connect"
        ? askToConnect(database, principal.agentId, (message as { params?: { arguments?: { service?: unknown } } }).params?.arguments?.service)
        : undefined;
      const answer = asked === undefined
        ? harnessWhoami(
          database,
          principal.agentId,
          (principal.agentId === undefined ? undefined : agentDisplayName(principal.agentId) ?? signedInAppName(database, principal.agentId))
            ?? externalMcpDisplayName,
        )
        : asked.ok ? { link: asked.link, next: asked.text } : undefined;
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
        const ended = heldCallsSince(database, open.attachmentId, open.since)
          .filter((invocationId) => endHeldCall(database, invocationId, "cancelled", HARNESS_STOPPED_TEXT, new Date().toISOString()));
        if (ended.length > 0) projectionChanged(database);
      }
      response.writeHead(202, { ...headers, "mcp-protocol-version": version, "content-length": 0 });
      response.end();
      return;
    }
    if (stopped !== undefined && !asks(message, "initialize") && !asks(message, "notifications/initialized")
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
      && !asks(message, "initialize") && !asks(message, "notifications/initialized") && !asks(message, "tools/list")) {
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
    response.once("close", () => { gone = true; });
    const requestKey = typeof message === "object" && message !== null && "id" in message
      ? `${principalKey}\n${JSON.stringify((message as { id?: unknown }).id ?? null)}`
      : undefined;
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
      if (principal.kind === "attachment" && currentAttachment?.credentialToolKey !== "invoke") {
        send(response, 403, { jsonrpc: "2.0", id: null, error: { code: -32003, message: "This attachment is not authorised for MCP tools." } });
        return;
      }
      // The grant owner is the endpoint's authenticated agent identity. Use
      // its current durable attachment for Toolkit policy resolution; the
      // old literal was only a pre-Toolkit compatibility fallback.
      open.attachmentId = currentAttachment?.attachmentId ?? "local-agent";
      if (requestKey !== undefined) openRequests.set(requestKey, open);
      answer = await answerMcpMessage(
        catalogue,
        sourceNames(),
        currentAttachment?.attachmentId ?? "local-agent",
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
        async (outcome) => await waitForOwner(database, outcome, principal.budgetMs, () => gone, () => open.stopped),
        mcpSessionOf(request.headers["mcp-session-id"]),
        // Code mode only, when the person chose it for this harness. Attaching keeps every tool, since its check calls invoke,
        // and so does a harness whose code mode may only read: the changes it may make directly must stay reachable.
        attachment?.lifecycleState !== "staging" && trustOn(database, "code_surface", { agentId: principal.agentId })
          && trustOn(database, "code_mode_changes", { agentId: principal.agentId }) ? "code" : "full",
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
    response.writeHead(answer.status, { ...headers, "mcp-protocol-version": version, ...(asks(message, "initialize") ? { "mcp-session-id": newMcpSession() } : {}), "content-length": Buffer.byteLength(body) });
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

  return { answerPost, refuseStream };
};
