import { sendOutbound, type OutboundResponse } from "./http-request.js";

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
const maximumTools = 256;
const maximumOperationKeyLength = 256;
const maximumLabelLength = 128;
const maximumDescriptionLength = 2048;
const maximumSchemaLength = 65536;
const maximumPages = 8;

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
}

const post = async (talk: Conversation, payload: Record<string, unknown>, awaiting?: number): Promise<OutboundResponse> =>
  sendOutbound({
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
    timeoutMs: callTimeoutMs,
    maximumBytes: maximumAnswerBytes,
    complete: awaiting === undefined ? eventDelivered : answerDelivered(awaiting),
  });

/** Sends one request and returns its result, or nothing when the server refused it. */
const ask = async (talk: Conversation, id: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
  const response = await post(talk, { jsonrpc: "2.0", id, method, params }, id);
  if (response.status < 200 || response.status > 299) return undefined;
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
  return {
    operationKey: name,
    label: (text(tool.title) ?? name).slice(0, maximumLabelLength),
    description: (text(tool.description) ?? "").slice(0, maximumDescriptionLength),
    inputSchema,
  };
};

export const createHttpToolSourceProbe = (): ToolSourceProbe => ({
  discoverTools: async (source, secret) => {
    const talk: Conversation = { source, secret, sessionId: undefined, negotiatedVersion: clientProtocolVersion };
    try {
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
      const serverName = text(asRecord(opening.serverInfo)?.name);
      if (serverName === undefined) return undefined;
      talk.negotiatedVersion = negotiated;
      const serverLabel = serverName;

      // The server is told the opening is complete before it is asked anything
      // else. A server within its rights to refuse work until it hears this.
      const acknowledged = await post(talk, { jsonrpc: "2.0", method: "notifications/initialized" });
      if (acknowledged.status < 200 || acknowledged.status > 299) return undefined;

      const tools: McpToolDescriptor[] = [];
      let cursor: string | undefined;
      for (let page = 0; page < maximumPages; page += 1) {
        const listing = await ask(talk, 2 + page, "tools/list", cursor === undefined ? {} : { cursor });
        if (listing === undefined) return undefined;
        const offered = listing.tools;
        if (!Array.isArray(offered)) return undefined;
        for (const entry of offered) {
          const tool = readTool(entry);
          // A tool the product cannot describe is not silently dropped: half a
          // catalogue would read as the whole one.
          if (tool === undefined) return undefined;
          tools.push(tool);
        }
        // Refusing is honest where truncating is not. A source larger than this
        // would be saved as a catalogue that claims to be complete.
        if (tools.length > maximumTools) return undefined;
        cursor = text(listing.nextCursor);
        if (cursor === undefined) return { serverLabel, protocolVersion: negotiated, tools };
      }
      return undefined;
    } catch {
      return undefined;
    }
  },
});
