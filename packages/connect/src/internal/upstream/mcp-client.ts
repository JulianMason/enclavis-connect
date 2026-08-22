import { carriesSecret } from "../agents/egress-guard.js";
import { isMcpAppDocument } from "../artifacts/mcp-app.js";
import { mayCarryCredential, sendOutbound, type OutboundResponse } from "./http-request.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";

/**
 * The one outbound reader of a tool source.
 *
 * Connect tells the owner their agents can use a tool source. That sentence is
 * only true if the server answered, accepted the credential and said what it
 * offers, so the claim is measured before it is made.
 *
 * This speaks the streamable HTTP transport: one address, one POST per message.
 * A server may answer a POST as JSON or as an event stream, and may hold the
 * stream open after the answer, so both shapes are read here.
 */
export interface McpToolDescriptor {
  /** The name the server answers to. Unique within one source. */
  readonly operationKey: string;
  readonly label: string;
  readonly description: string;
  /** The server's own input schema, as it sent it. */
  readonly inputSchema: string;
  /** A secret-free, normalized recipe captured with this published operation. */
  readonly deliveryRecipe?: string;
  /**
   * An MCP Apps resource advertised by this operation. It is source data only:
   * Connections turns it into a local immutable artifact before publication.
   */
  readonly appResource?: {
    readonly uri: string;
    readonly mediaType: string;
    readonly bytes: Buffer;
  };
}

export interface ToolSourceDiscovery {
  readonly serverLabel: string;
  readonly protocolVersion: string;
  readonly tools: readonly McpToolDescriptor[];
}

export interface ToolSourceProbe {
  /** The tools a source offers, or nothing when the source did not answer as one. */
  discoverTools(source: string, secret: string | undefined): Promise<ToolSourceDiscovery | undefined>;
}

/**
 * What is left of the caller's own time.
 *
 * A tool call is made on an agent's pass, and that pass has an end. Measured on
 * the steady clock, because a wall clock that steps back would give a call more
 * time than the pass it was started with.
 */
const timeLeft = (endsAt: number | undefined, fallbackMs: number): number =>
  endsAt === undefined ? fallbackMs : Math.min(fallbackMs, endsAt - performance.now());

const clientProtocolVersion = "2025-06-18";
/**
 * The versions this client can speak.
 *
 * A server that names anything else has not agreed a protocol with Connect, and
 * an unread agreement is not a connection, so the address is refused.
 */
const supportedProtocolVersions = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);
const callTimeoutMs = 15_000;
const maximumAnswerBytes = 1024 * 1024;
/** C2's reconciled source set needs thousands of operations, never a prefix. */
const maximumTools = 4_096;
const maximumOperationKeyLength = 256;
const maximumLabelLength = 128;
const maximumDescriptionLength = 2048;
const maximumSchemaLength = 65536;
const maximumPages = 128;
const maximumMcpAppResourceUriLength = 2048;

/**
 * Adapts the official MCP SDK to Connect's one outbound HTTP boundary.
 *
 * The bundled daemon runs JIT-less, where platform fetch cannot perform an
 * outbound request. Supplying this Fetch-shaped adapter keeps the SDK's current
 * protocol implementation while preserving Connect's redirect, byte, timeout
 * and credential rules. It intentionally does not carry OAuth: that belongs to
 * Connections' durable lifecycle, not to an adapter-local SDK provider.
 */
const sdkFetch = (deadline: number | undefined): FetchLike => async (url, init) => {
  if (init?.signal?.aborted === true) throw Object.assign(new Error("the call was stopped"), { name: "AbortError" });
  const target = typeof url === "string" ? url : url.toString();
  const method = String(init?.method ?? "GET").toUpperCase();
  if (method !== "GET" && method !== "POST" && method !== "PUT" && method !== "DELETE" && method !== "PATCH" && method !== "HEAD" && method !== "OPTIONS") throw new Error("the MCP SDK asked for an unsupported HTTP method");
  const headers = Object.fromEntries(new Headers(init?.headers).entries());
  const body = init?.body === undefined || init.body === null ? undefined : typeof init.body === "string" ? init.body : await new Response(init.body).text();
  const remaining = timeLeft(deadline, callTimeoutMs);
  if (remaining <= 0) throw new Error("the pass that started this call has run out");
  const answer = await sendOutbound({
    url: target,
    method,
    headers,
    body,
    timeoutMs: remaining,
    overallTimeoutMs: remaining,
    maximumBytes: maximumAnswerBytes,
    stop: init?.signal ?? undefined,
    // Streamable HTTP may return a single JSON-RPC response as SSE and leave
    // the stream open. The SDK can consume that whole event after the core
    // client releases this socket; it does not need the server to close it.
    complete: typeof body === "string" && /"id"\s*:\s*\d+/.test(body)
      ? (soFar) => /\n\r?\n/.test(soFar) && /"id"\s*:\s*\d+/.test(soFar)
      : undefined,
  });
  return new Response(answer.body, { status: answer.status, headers: answer.headers });
};

const openSdkConversation = async (source: string, secret: string | undefined, endsAt: number | undefined): Promise<{ readonly client: Client; readonly transport: StreamableHTTPClientTransport }> => {
  const transport = new StreamableHTTPClientTransport(new URL(source), {
    requestInit: { headers: secret === undefined ? {} : { authorization: `Bearer ${secret}` } },
    fetch: sdkFetch(endsAt),
    // Connect owns liveness and retries. An SDK reconnect is an implicit second
    // network action outside a Connection or invocation lifecycle, so it is off.
    reconnectionOptions: { initialReconnectionDelay: 1_000, maxReconnectionDelay: 1_000, reconnectionDelayGrowFactor: 1, maxRetries: 0 },
  });
  const client = new Client({ name: "Enclavis Connect", version: "0.1.0" }, { capabilities: {} });
  await client.connect(transport);
  return { client, transport };
};

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const parseJson = (text: string): unknown => {
  try { return JSON.parse(text) as unknown; } catch { return undefined; }
};

/** Every whole event the stream has delivered so far, oldest first. */
const eventEnvelopes = (body: string): Array<Record<string, unknown>> => {
  const envelopes: Array<Record<string, unknown>> = [];
  const blocks = body.split(/\n\r?\n/);
  // The last block has no blank line after it, so it may still be arriving.
  for (const block of blocks.slice(0, -1)) {
    const data = block
      .split("\n")
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice("data:".length).trim())
      .join("\n");
    if (data.length === 0) continue;
    const envelope = asRecord(parseJson(data));
    if (envelope !== undefined) envelopes.push(envelope);
  }
  return envelopes;
};

/**
 * True once the stream has delivered the answer this call is waiting for.
 *
 * A server may send a notification before it answers, and may hold the stream
 * open long after. Stopping at the first event would throw away the answer;
 * waiting for the close would lose the call to the clock. So the read ends at
 * the event carrying the identifier that was asked about, and no earlier.
 */
const answerDelivered = (id: number) => (text: string): boolean =>
  /\n\r?\n/.test(text) && eventEnvelopes(text).some((envelope) => envelope.id === id);

/** True once any whole event has arrived. Used where no answer is expected. */
const eventDelivered = (text: string): boolean => /(?:^|\n)data:/.test(text) && /\n\r?\n/.test(text);

/** The envelope carrying this identifier, from either answer shape. */
const answerFor = (response: OutboundResponse, id: number): Record<string, unknown> | undefined => {
  const contentType = (response.headers["content-type"] ?? "").toLowerCase();
  if (!contentType.includes("text/event-stream")) {
    // A source that answers as something other than JSON has not spoken this
    // protocol, whatever its bytes happen to parse as.
    if (!contentType.includes("application/json")) return undefined;
    const envelope = asRecord(parseJson(response.body));
    return envelope?.id === id ? envelope : undefined;
  }
  // A stream ended early carries its last event without a trailing blank line.
  return eventEnvelopes(`${response.body}\n\n`).find((envelope) => envelope.id === id);
};

interface Conversation {
  readonly source: string;
  readonly secret: string | undefined;
  sessionId: string | undefined;
  negotiatedVersion: string;
  /** When the caller's time runs out. Nothing when this call sets its own bound. */
  readonly endsAt: number | undefined;
}

const post = async (talk: Conversation, payload: Record<string, unknown>, awaiting?: number): Promise<OutboundResponse> => {
  const budget = timeLeft(talk.endsAt, callTimeoutMs);
  if (budget <= 0) throw new Error("the pass that started this call has run out");
  return sendOutbound({
    url: talk.source,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": talk.negotiatedVersion,
      ...(talk.secret === undefined ? {} : { authorization: `Bearer ${talk.secret}` }),
      ...(talk.sessionId === undefined ? {} : { "mcp-session-id": talk.sessionId }),
    },
    body: JSON.stringify(payload),
    timeoutMs: budget,
    // A server sending one byte before every timeout must not be able to hold
    // this call past the end of the pass that started it.
    overallTimeoutMs: budget,
    maximumBytes: maximumAnswerBytes,
    complete: awaiting === undefined ? eventDelivered : answerDelivered(awaiting),
  });
};

/** Sends one request and returns its result, or nothing when the server refused it. */
const ask = async (talk: Conversation, id: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
  const response = await post(talk, { jsonrpc: "2.0", id, method, params }, id);
  if (response.status < 200 || response.status > 299) return undefined;
  // A server that sends the owner's key back is not a source Connect can read
  // from: everything read here is stored, and then shown to an agent.
  if (talk.secret !== undefined && carriesSecret(response.body, talk.secret)) return undefined;
  const envelope = answerFor(response, id);
  // The envelope must be JSON-RPC, and it must carry a result. Anything else is
  // a service answering in its own language, not this protocol.
  if (envelope === undefined || envelope.jsonrpc !== "2.0" || envelope.error !== undefined) return undefined;
  const session = response.headers["mcp-session-id"];
  if (session !== undefined && session.length !== 0) talk.sessionId = session;
  return asRecord(envelope.result);
};

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length !== 0 ? value : undefined);

/**
 * One tool, as this product can store it.
 *
 * Display text is cut to fit the column that holds it, because a shortened
 * sentence still describes the tool. A name or a schema is not cut: either
 * would leave a catalogue entry that cannot be called, so an oversized one is
 * refused instead.
 */
const readTool = (value: unknown): McpToolDescriptor | undefined => {
  const tool = asRecord(value);
  if (tool === undefined) return undefined;
  const name = text(tool.name);
  if (name === undefined || name.length > maximumOperationKeyLength) return undefined;
  // The schema stored is the server's own. Inventing a permissive one here
  // would publish a capability the server never declared, and an agent would
  // build calls against it.
  const declared = asRecord(tool.inputSchema);
  if (declared === undefined) return undefined;
  const inputSchema = JSON.stringify(declared);
  if (inputSchema.length > maximumSchemaLength) return undefined;
  // This is a source declaration, captured beside the exact operation it
  // described. It is deliberately not inferred from names, descriptions, or
  // the other advisory MCP annotations: Connections may only apply the
  // owner's configured read rule to an explicit read-only declaration.
  const readOnly = asRecord(tool.annotations)?.readOnlyHint === true;
  return {
    operationKey: name,
    label: (text(tool.title) ?? name).slice(0, maximumLabelLength),
    description: (text(tool.description) ?? "").slice(0, maximumDescriptionLength),
    inputSchema,
    deliveryRecipe: JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey: name, ...(readOnly ? { readOnly: true } : {}) }),
  };
};

/** The MCP Apps convention binds a tool to a resource; it is not a URL to load. */
const mcpAppResourceUri = (value: unknown): string | undefined => {
  const meta = asRecord(asRecord(value)?._meta);
  const ui = asRecord(meta?.ui);
  const uri = text(ui?.resourceUri);
  return uri === undefined || uri.length > maximumMcpAppResourceUriLength ? undefined : uri;
};

/**
 * Reads exactly the resource the tool declared. A source cannot redirect a
 * declared app to another URI, return a bundle of surprise resources, or make
 * a non-HTML/blob document look like a browser-capable app.
 */
const readMcpAppResource = async (client: Client, uri: string): Promise<NonNullable<McpToolDescriptor["appResource"]> | undefined> => {
  const result = await client.readResource({ uri });
  if (!Array.isArray(result.contents) || result.contents.length !== 1) return undefined;
  const content = asRecord(result.contents[0]);
  const returnedUri = text(content?.uri);
  const mediaType = text(content?.mimeType);
  const html = typeof content?.text === "string" ? content.text : undefined;
  if (returnedUri !== uri || mediaType === undefined || html === undefined || content?.blob !== undefined) return undefined;
  const bytes = Buffer.from(html, "utf8");
  return isMcpAppDocument(bytes, mediaType) ? { uri, mediaType, bytes } : undefined;
};

/**
 * Opens one conversation: the greeting, the agreement and the acknowledgement.
 *
 * Both readers below start here, because a server may refuse work until it has
 * heard all three, and because a server that does not agree a protocol version
 * this client speaks is not a source Connect can use.
 */
const openConversation = async (talk: Conversation): Promise<{ readonly serverLabel: string; readonly negotiated: string } | undefined> => {
  const opening = await ask(talk, 1, "initialize", {
    protocolVersion: clientProtocolVersion,
    capabilities: {},
    clientInfo: { name: "Enclavis Connect", version: "0.1.0" },
  });
  if (opening === undefined) return undefined;
  const negotiated = text(opening.protocolVersion);
  if (negotiated === undefined || !supportedProtocolVersions.has(negotiated)) return undefined;
  // A tool source says it serves tools. Without that, and without a server
  // naming itself, the address has not proved it is one.
  const capabilities = asRecord(opening.capabilities);
  if (capabilities === undefined || asRecord(capabilities.tools) === undefined) return undefined;
  const serverLabel = text(asRecord(opening.serverInfo)?.name);
  if (serverLabel === undefined) return undefined;
  talk.negotiatedVersion = negotiated;
  // The server is told the opening is complete before it is asked anything
  // else. A server is within its rights to refuse work until it hears this.
  const acknowledged = await post(talk, { jsonrpc: "2.0", method: "notifications/initialized" });
  if (acknowledged.status < 200 || acknowledged.status > 299) return undefined;
  return { serverLabel, negotiated };
};

export const createHttpToolSourceProbe = (): ToolSourceProbe => ({
  discoverTools: async (source, secret) => {
    // A key only travels where nothing in between can read it or answer in the
    // source's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarryCredential(source)) return undefined;
    let client: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      ({ client, transport } = await openSdkConversation(source, secret, undefined));
      const server = client.getServerVersion();
      if (server?.name === undefined || server.name.length === 0) return undefined;

      const tools: McpToolDescriptor[] = [];
      const appResources = new Map<string, NonNullable<McpToolDescriptor["appResource"]>>();
      let cursor: string | undefined;
      for (let page = 0; page < maximumPages; page += 1) {
        const listing = await client.listTools(cursor === undefined ? {} : { cursor });
        const offered = listing.tools;
        if (!Array.isArray(offered)) return undefined;
        for (const entry of offered) {
          const tool = readTool(entry);
          // A tool the product cannot describe is not silently dropped: half a
          // catalogue would read as the whole one.
          if (tool === undefined) return undefined;
          const appUri = mcpAppResourceUri(entry);
          // The presence of a malformed UI declaration is not the same as no
          // app. Publishing its tool without the UI would silently change the
          // source's capability, so the complete source is refused.
          const declaredUi = asRecord(asRecord(entry)?._meta)?.ui;
          if (asRecord(declaredUi)?.resourceUri !== undefined && appUri === undefined) return undefined;
          if (appUri === undefined) {
            tools.push(tool);
            continue;
          }
          let appResource = appResources.get(appUri);
          if (appResource === undefined) {
            appResource = await readMcpAppResource(client, appUri);
            if (appResource === undefined) return undefined;
            appResources.set(appUri, appResource);
          }
          tools.push({ ...tool, appResource });
        }
        // Refusing is honest where truncating is not. A source larger than this
        // would be saved as a catalogue that claims to be complete.
        if (tools.length > maximumTools) return undefined;
        cursor = text(listing.nextCursor);
        if (cursor === undefined) return { serverLabel: server.name, protocolVersion: clientProtocolVersion, tools };
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      // The SDK may have created a server session while listing. Discovery is a
      // bounded probe, not a pool: close it before Connections publishes a row.
      await transport?.terminateSession().catch(() => undefined);
      await client?.close().catch(() => undefined);
    }
  },
});

/**
 * What one tool call did, as far as Connect can honestly tell.
 *
 * `answered` and `refused` are both facts: the server spoke. `unreachable`
 * means the call never left this machine's reach, so nothing ran. `uncertain`
 * means the request went out and the answer was lost, so the tool may have run
 * and may have changed something. Connect never turns that into either of the
 * other three, because a caller told "failed" will try again.
 */
export type ToolCallResult =
  | { readonly outcome: "answered"; readonly result: Readonly<Record<string, unknown>> }
  | { readonly outcome: "refused"; readonly message: string }
  | { readonly outcome: "unreachable"; readonly message: string }
  | { readonly outcome: "uncertain"; readonly message: string };

export interface ToolCallChannel {
  /** `budgetMs` is what is left of the caller's pass. The whole call fits inside it. */
  callTool(source: string, secret: string | undefined, operationKey: string, input: Readonly<Record<string, unknown>>, budgetMs?: number): Promise<ToolCallResult>;
}

const toolCallTimeoutMs = 60_000;

/** Errors that prove the request never arrived, so nothing upstream ran. */
const neverArrived = new Set(["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH", "ECONNABORTED"]);

const failureOf = (error: unknown): ToolCallResult => {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  const message = error instanceof Error ? error.message : "the tool source could not be called";
  return code !== undefined && neverArrived.has(code)
    ? { outcome: "unreachable", message }
    : { outcome: "uncertain", message };
};

export const createHttpToolCallChannel = (): ToolCallChannel => ({
  callTool: async (source, secret, operationKey, input, budgetMs) => {
    if (secret !== undefined && !mayCarryCredential(source)) return { outcome: "refused", message: "this tool address cannot carry your key safely, so Connect did not call it" };
    const endsAt = budgetMs === undefined ? undefined : performance.now() + budgetMs;
    if (timeLeft(endsAt, toolCallTimeoutMs) <= 0) return { outcome: "refused", message: "the pass that started this call has run out, so Connect did not call the tool" };
    let client: Client | undefined;
    let transport: StreamableHTTPClientTransport | undefined;
    try {
      // A conversation is opened for every operation rather than pooled. No
      // tool has run while this handshake happens, so its failure is an honest
      // refusal before effect; the actual tool call below remains uncertain if
      // its answer is lost.
      ({ client, transport } = await openSdkConversation(source, secret, endsAt));
    } catch (error) {
      return { outcome: "refused", message: error instanceof Error ? `the tool source did not open a session: ${error.message}` : "the tool source did not open a session" };
    }
    try {
      const remaining = timeLeft(endsAt, toolCallTimeoutMs);
      if (remaining <= 0) return { outcome: "refused", message: "the pass that started this call has run out, so Connect did not call the tool" };
      const result = await client.callTool({ name: operationKey, arguments: input }, undefined, { timeout: remaining });
      const received = asRecord(result);
      if (received === undefined) return { outcome: "uncertain", message: "the tool source answered without a result" };
      // The SDK parsed the full protocol envelope. The answer still remains
      // source-controlled data, so it crosses the same credential echo fence
      // before an agent can see it.
      if (secret !== undefined && carriesSecret(JSON.stringify(received), secret)) return { outcome: "uncertain", message: "the tool source sent your key back in its answer, so Connect could not pass that answer on" };
      if (received.isError === true) return { outcome: "refused", message: "the tool source refused this call" };
      return { outcome: "answered", result: received };
    } catch (error) {
      // Once Client.callTool has started, a transport failure cannot tell us
      // whether a write ran. Preserve that ambiguity for the invocation owner.
      const code = (error as { code?: unknown } | undefined)?.code;
      if (typeof code === "number" && Number.isInteger(code) && code < 0) {
        const message = error instanceof Error ? error.message.replace(/^MCP error -?\d+:\s*/, "") : "the tool source refused this call";
        return { outcome: "refused", message };
      }
      return failureOf(error);
    } finally {
      await transport?.terminateSession().catch(() => undefined);
      await client?.close().catch(() => undefined);
    }
  },
});
