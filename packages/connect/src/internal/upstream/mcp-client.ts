import { carriesSecret } from "../agents/egress-guard.js";
import { isMcpAppDocument } from "../artifacts/mcp-app.js";
import { browsePathRefusal, browseReads } from "./browse-pin.js";
import { mayCarryCredential, sendOutbound, type OutboundResponse } from "./http-request.js";
import { openStdio, parseStdioSource, type StdioSession } from "./stdio-source.js";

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
  /** Why the source cannot be connected, in words the owner can act on. Only with no tools. */
  readonly refusal?: string;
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

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

const text = (value: unknown): string | undefined => (typeof value === "string" && value.length !== 0 ? value : undefined);

const parseJson = (body: string): unknown => {
  try { return JSON.parse(body) as unknown; } catch { return undefined; }
};

export const supportedProtocolVersions = new Set(["2025-06-18", "2025-03-26", "2024-11-05"]);

/** Every complete SSE message, including a final event without a blank line. */
const eventEnvelopes = (body: string): Array<Record<string, unknown>> => body.replace(/\r\n/g, "\n").split("\n\n").flatMap((block) => {
  const data = block.split("\n").filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
  const envelope = asRecord(parseJson(data));
  return envelope === undefined ? [] : [envelope];
});

const answerFor = (response: OutboundResponse, id: number): Record<string, unknown> | undefined => {
  const contentType = (response.headers["content-type"] ?? "").toLowerCase();
  if (contentType.includes("text/event-stream")) return eventEnvelopes(response.body).find((envelope) => envelope.id === id);
  if (!contentType.includes("application/json")) return undefined;
  const envelope = asRecord(parseJson(response.body));
  return envelope?.id === id ? envelope : undefined;
};

interface Conversation {
  readonly withdrawn?: (() => boolean) | undefined;
  readonly source: string;
  readonly secret: string | undefined;
  sessionId?: string;
  negotiatedVersion: string;
  readonly endsAt: number | undefined;
  toolsChanged?: true;
  stdio?: StdioSession;
}

/** A local stdio program never puts the key on a wire; a remote address has to earn it. */
const mayCarry = (source: string): boolean => parseStdioSource(source) !== undefined || mayCarryCredential(source);

const responseComplete = (id: number) => (body: string): boolean => /\n\r?\n/.test(body) && eventEnvelopes(body).some((envelope) => envelope.id === id);

const post = async (talk: Conversation, payload: Record<string, unknown>, id?: number): Promise<OutboundResponse> => {
  const body = JSON.stringify(payload);
  if (Buffer.byteLength(body) > maximumAnswerBytes) throw new Error("the MCP request is larger than this call accepts");
  const budget = timeLeft(talk.endsAt, callTimeoutMs);
  if (budget <= 0) throw new Error("the pass that started this call has run out");
  if (parseStdioSource(talk.source) !== undefined) {
    talk.stdio ??= await openStdio(talk.source, talk.secret);
    return talk.stdio.send(payload, id, budget);
  }
  const response = await sendOutbound({
    url: talk.source,
    withdrawn: talk.withdrawn,
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
      "mcp-protocol-version": talk.negotiatedVersion,
      ...(talk.secret === undefined ? {} : { authorization: `Bearer ${talk.secret}` }),
      ...(talk.sessionId === undefined ? {} : { "mcp-session-id": talk.sessionId }),
    },
    body,
    timeoutMs: budget,
    overallTimeoutMs: budget,
    maximumBytes: maximumAnswerBytes,
    complete: id === undefined ? undefined : responseComplete(id),
  });
  const session = response.headers["mcp-session-id"];
  if (session !== undefined && session.length !== 0) talk.sessionId = session;
  return response;
};

const ask = async (talk: Conversation, id: number, method: string, params: Record<string, unknown>): Promise<Record<string, unknown> | undefined> => {
  const response = await post(talk, { jsonrpc: "2.0", id, method, params }, id);
  if (response.status >= 400 && response.status < 500) throw Object.assign(new Error(`the tool source answered ${response.status}`), { code: -32000, status: response.status });
  if (response.status < 200 || response.status > 299 || (talk.secret !== undefined && carriesSecret(response.body, talk.secret))) return undefined;
  const envelope = answerFor(response, id);
  // A source may say its tool list changed inside the stream of any answer.
  if ((response.headers["content-type"] ?? "").includes("text/event-stream") && eventEnvelopes(response.body).some((event) => event.method === "notifications/tools/list_changed")) talk.toolsChanged = true;
  if (envelope?.jsonrpc !== "2.0") return undefined;
  if (envelope.error !== undefined) {
    const error = asRecord(envelope.error);
    const message = text(error?.message) ?? "the tool source returned a JSON-RPC error";
    const code = typeof error?.code === "number" ? error.code : undefined;
    throw Object.assign(new Error(message), code === undefined ? {} : { code });
  }
  return asRecord(envelope.result);
};

const openConversation = async (talk: Conversation): Promise<{ readonly serverLabel: string } | undefined> => {
  const opening = await ask(talk, 1, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "Enclavis Connect", version: "0.1.0" } });
  if (opening === undefined) return undefined;
  const negotiated = text(opening.protocolVersion);
  const serverLabel = text(asRecord(opening.serverInfo)?.name);
  if (negotiated === undefined || !supportedProtocolVersions.has(negotiated) || serverLabel === undefined) return undefined;
  talk.negotiatedVersion = negotiated;
  const initialized = await post(talk, { jsonrpc: "2.0", method: "notifications/initialized" });
  return initialized.status >= 200 && initialized.status <= 299 ? { serverLabel } : undefined;
};

const closeConversation = async (talk: Conversation): Promise<void> => {
  talk.stdio?.close();
  if (talk.sessionId === undefined) return;
  const budget = timeLeft(talk.endsAt, callTimeoutMs);
  if (budget <= 0) return;
  await sendOutbound({ url: talk.source, method: "DELETE", headers: { accept: "application/json", "mcp-protocol-version": talk.negotiatedVersion, "mcp-session-id": talk.sessionId, ...(talk.secret === undefined ? {} : { authorization: `Bearer ${talk.secret}` }) }, timeoutMs: budget, overallTimeoutMs: budget, maximumBytes: maximumAnswerBytes, quiet: true }).catch(() => undefined);
};

/**
 * One tool, as this product can store it.
 *
 * Display text is cut to fit the column that holds it, because a shortened
 * sentence still describes the tool. A name or a schema is not cut: either
 * would leave a catalogue entry that cannot be called, so an oversized one is
 * refused instead.
 */
const readTool = (source: string, value: unknown): McpToolDescriptor | undefined => {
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
  const deepWikiRead = source === "https://mcp.deepwiki.com/mcp"
    && name === "read_wiki_structure"
    && Array.isArray(declared.required) && declared.required.length === 1 && declared.required[0] === "repoName"
    && asRecord(declared.properties)?.repoName !== undefined
    && asRecord(asRecord(declared.properties)?.repoName)?.type === "string";
  const readOnly = asRecord(tool.annotations)?.readOnlyHint === true || deepWikiRead || browseReads(source, name);
  return {
    operationKey: name,
    label: (text(tool.title) ?? name).slice(0, maximumLabelLength),
    description: (text(tool.description) ?? "").slice(0, maximumDescriptionLength),
    inputSchema,
    // Only a tool the source says outright may destroy reads as destructive; the spec's unstated default would mark every write.
    deliveryRecipe: JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey: name, ...(readOnly ? { readOnly: true } : asRecord(tool.annotations)?.destructiveHint === true ? { destructive: true } : {}) }),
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
const readMcpAppResource = async (talk: Conversation, uri: string, id: number): Promise<NonNullable<McpToolDescriptor["appResource"]> | undefined> => {
  const result = await ask(talk, id, "resources/read", { uri });
  const contents = result?.contents;
  if (!Array.isArray(contents) || contents.length !== 1) return undefined;
  const content = asRecord(contents[0]);
  const returnedUri = text(content?.uri);
  const mediaType = text(content?.mimeType);
  const html = typeof content?.text === "string" ? content.text : undefined;
  if (returnedUri !== uri || mediaType === undefined || html === undefined || content?.blob !== undefined) return undefined;
  const bytes = Buffer.from(html, "utf8");
  return isMcpAppDocument(bytes, mediaType) ? { uri, mediaType, bytes } : undefined;
};

export const createHttpToolSourceProbe = (): ToolSourceProbe => ({
  discoverTools: async (source, secret) => {
    // A key only travels where nothing in between can read it or answer in the
    // source's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarry(source)) return undefined;
    const talk: Conversation = { source, secret, negotiatedVersion: clientProtocolVersion, endsAt: undefined };
    try {
      const opened = await openConversation(talk);
      if (opened === undefined) return undefined;

      const tools: McpToolDescriptor[] = [];
      const appResources = new Map<string, NonNullable<McpToolDescriptor["appResource"]>>();
      let cursor: string | undefined;
      for (let page = 0; page < maximumPages; page += 1) {
        const listing = await ask(talk, page + 2, "tools/list", cursor === undefined ? {} : { cursor });
        const offered = listing?.tools;
        if (!Array.isArray(offered)) return undefined;
        for (const entry of offered) {
          const tool = readTool(source, entry);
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
            appResource = await readMcpAppResource(talk, appUri, maximumPages + tools.length + 2);
            if (appResource === undefined) return undefined;
            appResources.set(appUri, appResource);
          }
          tools.push({ ...tool, appResource });
        }
        // Refusing is honest where truncating is not. A source larger than this
        // would be saved as a catalogue that claims to be complete.
        if (tools.length > maximumTools) return undefined;
        cursor = text(listing?.nextCursor);
        if (cursor === undefined) return { serverLabel: opened.serverLabel, protocolVersion: talk.negotiatedVersion, tools };
      }
      return undefined;
    } catch {
      return undefined;
    } finally {
      // Discovery is a bounded probe, not a pool: close its server session
      // before Connections publishes a row.
      await closeConversation(talk);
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
  | { readonly outcome: "answered"; readonly result: Readonly<Record<string, unknown>>; readonly toolsChanged?: true }
  /** unauthorized: the source answered 401, so no tool ran and a fresh sign in may be tried once. */
  | { readonly outcome: "refused"; readonly message: string; readonly unauthorized?: true }
  | { readonly outcome: "unreachable"; readonly message: string }
  | { readonly outcome: "uncertain"; readonly message: string };

export interface ToolCallChannel {
  /** `budgetMs` is what is left of the caller's pass. The whole call fits inside it. */
  /** `meta` goes as the call's `_meta`; a source sent it may explain its own refusal, and that text is kept. */
  callTool(source: string, secret: string | undefined, operationKey: string, input: Readonly<Record<string, unknown>>, budgetMs?: number, withdrawn?: () => boolean, meta?: Readonly<Record<string, unknown>>): Promise<ToolCallResult>;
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
  callTool: async (source, secret, operationKey, input, budgetMs, withdrawn, meta) => {
    if (secret !== undefined && !mayCarry(source)) return { outcome: "refused", message: "this tool address cannot carry your key safely, so Connect did not call it" };
    const outside = browsePathRefusal(source, secret, operationKey, input);
    if (outside !== undefined) return { outcome: "refused", message: outside };
    const endsAt = budgetMs === undefined ? undefined : performance.now() + budgetMs;
    if (timeLeft(endsAt, toolCallTimeoutMs) <= 0) return { outcome: "refused", message: "the pass that started this call has run out, so Connect did not call the tool" };
    const talk: Conversation = { source, secret, negotiatedVersion: clientProtocolVersion, endsAt, withdrawn };
    try {
      // A conversation is opened for every operation rather than pooled. No
      // tool has run while this handshake happens, so its failure is an honest
      // refusal before effect; the actual tool call below remains uncertain if
      // its answer is lost.
      try {
        if (await openConversation(talk) === undefined) return { outcome: "refused", message: "the tool source did not open a session" };
      } catch (error) {
        return { outcome: "refused", message: error instanceof Error ? `the tool source did not open a session: ${error.message}` : "the tool source did not open a session", ...((error as { status?: unknown } | undefined)?.status === 401 ? { unauthorized: true as const } : {}) };
      }
      const remaining = timeLeft(endsAt, toolCallTimeoutMs);
      if (remaining <= 0) return { outcome: "refused", message: "the pass that started this call has run out, so Connect did not call the tool" };
      if (withdrawn?.()) return { outcome: "refused", message: "The schedule stopped before the tool call." };
      const received = await ask(talk, 2, "tools/call", { name: operationKey, arguments: input, ...(meta === undefined ? {} : { _meta: meta }) });
      if (received === undefined) return { outcome: "uncertain", message: "the tool source answered without a result" };
      const said = meta === undefined || !Array.isArray(received.content) ? undefined : text(asRecord(received.content[0])?.text);
      if (received.isError === true) return { outcome: "refused", message: said?.slice(0, 2048) ?? "the tool source refused this call" };
      return { outcome: "answered", result: received, ...(talk.toolsChanged || talk.stdio?.toolsChanged() ? { toolsChanged: true as const } : {}) };
    } catch (error) {
      // Once Client.callTool has started, a transport failure cannot tell us
      // whether a write ran. Preserve that ambiguity for the invocation owner.
      const code = (error as { code?: unknown } | undefined)?.code;
      if (typeof code === "number" && Number.isInteger(code) && code < 0) {
        const message = error instanceof Error ? error.message.replace(/^MCP error -?\d+:\s*/, "") : "the tool source refused this call";
        return { outcome: "refused", message, ...((error as { status?: unknown }).status === 401 ? { unauthorized: true as const } : {}) };
      }
      return failureOf(error);
    } finally {
      await closeConversation(talk);
    }
  },
});
