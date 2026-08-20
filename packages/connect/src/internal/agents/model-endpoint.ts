import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, fstatSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { listCatalogueModels, listModelConnections, type ModelConnectionRow } from "../persistence/model-connection-store.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { mayCarryCredential, sendOutbound } from "../upstream/http-request.js";
import type { Catalogue } from "../../catalogue/index.js";
import { allowedContentType, carriesSecret, createStreamGuard } from "./egress-guard.js";
import type { EndpointWitness } from "./canary-witness.js";
import { answerMcpMessage, mcpProtocolVersion, type McpAnswer } from "./mcp-resource.js";
import { grantLifetimeMs, type GrantRegister } from "./grants.js";

/**
 * The endpoint an attached agent talks to.
 *
 * One address carries both authorities an agent needs: the models, in the
 * OpenAI shape those agents already speak, and the tools, as one MCP server.
 * It binds loopback only, it answers nothing without a live grant, and it is
 * the only place an upstream key is added to a call. The agent sends its short
 * lived grant; Connect sends the owner's key. That exchange is the whole point
 * of this endpoint: the key never reaches an agent's configuration, its prompts
 * or its logs.
 */
export interface ModelEndpoint {
  readonly origin: string;
  /**
   * True when this daemon served on another address last time and could not
   * have it back. Every agent attached before now names the old address in its
   * own configuration, so those agents cannot reach Connect until they are
   * attached again. Nothing pretends otherwise.
   */
  readonly moved: boolean;
  close(): Promise<void>;
}

export interface ModelEndpointOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly grants: GrantRegister;
  readonly catalogue: Catalogue;
  /**
   * Told what arrived, so an attachment is proved by this daemon's own reading
   * rather than by what an agent's command printed.
   */
  readonly witness?: EndpointWitness;
  /**
   * Where the served address is remembered between runs.
   *
   * An attached agent holds this address in its own configuration file, so a
   * daemon that took a new port on every start would break every agent it had
   * ever attached. Left out, the endpoint takes any free port and remembers
   * nothing, which is what a test wants.
   */
  readonly addressFile?: string;
}

/** Whether this message is a call of the named method. */
const asks = (message: unknown, method: string): boolean =>
  typeof message === "object" && message !== null && (message as { method?: unknown }).method === method;

/** The tool a call names, when it names one as text. */
const toolNamed = (message: unknown): string | undefined => {
  if (typeof message !== "object" || message === null) return undefined;
  const params = (message as { params?: unknown }).params;
  if (typeof params !== "object" || params === null) return undefined;
  const name = (params as { name?: unknown }).name;
  return typeof name === "string" ? name : undefined;
};

/** The tools a listing carried, read back from the answer Connect gave. */
const toolsListed = (value: unknown): readonly string[] => {
  if (typeof value !== "object" || value === null) return [];
  const result = (value as { result?: unknown }).result;
  if (typeof result !== "object" || result === null) return [];
  const tools = (result as { tools?: unknown }).tools;
  if (!Array.isArray(tools)) return [];
  const names: string[] = [];
  for (const tool of tools) {
    const named = typeof tool === "object" && tool !== null ? (tool as { name?: unknown }).name : undefined;
    if (typeof named === "string") names.push(named);
  }
  return names;
};

/** Whether a JSON-RPC answer carries an error rather than a result. */
const refuses = (value: unknown): boolean =>
  typeof value === "object" && value !== null && (value as { error?: unknown }).error !== undefined;

/**
 * Whether an answer that arrived whole says the model refused.
 *
 * An upstream may report a failure under a 200, and both dialects report it the
 * same way: a body whose top level is an error. A canary counts an answer the
 * agent received, so a refusal dressed as success counts as nothing.
 */
const bodyRefuses = (body: string): boolean => {
  try { return refuses(JSON.parse(body) as unknown); } catch { return false; }
};

/**
 * Watches a streamed answer for the model saying it refused.
 *
 * A failure can arrive inside a tidy stream sent with a 200, so the status
 * alone does not say the agent was answered. This reads only the two words both
 * dialects use to name a failure, and it reads across the seam between one
 * piece of the stream and the next. It decides nothing the agent sees: every
 * byte is passed on either way. It decides only whether Connect will say it
 * watched a model answer this agent.
 */
const createRefusalWatch = () => {
  let tail = "";
  let refused = false;
  return {
    read: (bytes: Buffer): void => {
      const text = tail + bytes.toString("utf8");
      if (/^event:[ \t]*error[ \t]*$/m.test(text) || /"type"[ \t]*:[ \t]*"error"/.test(text)) refused = true;
      tail = text.slice(-64);
    },
    refused: (): boolean => refused,
  };
};

/** The one tool address. An agent's configuration names this and nothing else. */
const toolPath = "/mcp";
/** Where a caller with no pass is told how to get one. Public by design: it holds no secret. */
const discoveryPaths = new Set(["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"]);

const maximumRequestBytes = 1024 * 1024;
const maximumAnswerBytes = 8 * 1024 * 1024;
/** A streamed answer is passed straight on, so its size is a transfer bound, not memory. */
const maximumStreamBytes = 64 * 1024 * 1024;
/** A local model answers in its own time. This is long enough to let it think. */
const upstreamTimeoutMs = 180_000;
/** While a stream is still arriving the call has not hung. This is the quiet time allowed. */
const streamIdleMs = 120_000;
/** How often a call in flight looks again at whether it still has authority. */
const grantWatchMs = 250;
/**
 * How many model calls Connect carries at once.
 *
 * One pass may start any number of calls, and each held call holds a socket to
 * the upstream and memory here. A bound means a careless or hostile agent
 * slows itself down rather than the daemon.
 */
const maximumCallsAtOnce = 8;
/**
 * How many requests this endpoint reads at once.
 *
 * A request is counted before its body is read, because a body may be a
 * megabyte and the cost of holding it starts long before the call it asks for
 * is admitted.
 */
const maximumRequestsAtOnce = 32;
/** A read from the credential store that takes longer than this is a read that has stalled. */
const credentialReadMs = 10_000;

const headers = {
  "content-type": "application/json",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
};

const send = (response: ServerResponse, status: number, value: unknown): void => {
  const body = JSON.stringify(value);
  response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const sendRaw = (response: ServerResponse, status: number, body: string): void => {
  response.writeHead(status, { ...headers, "content-length": Buffer.byteLength(body) });
  response.end(body);
};

const failure = (message: string, type: string): { error: { message: string; type: string } } => ({ error: { message, type } });

/** A refusal this endpoint decided on, with the words the agent is given. */
class EndpointRefusal extends Error {
  constructor(readonly status: number, readonly plain: string, readonly kind: string) {
    super(plain);
  }
}

/** The named headers this request carried, and nothing besides. */
const carriedFrom = (request: IncomingMessage): Readonly<Record<string, string>> => {
  const named: Record<string, string> = {};
  for (const name of carriedHeaders) {
    const value = request.headers[name];
    if (typeof value === "string") named[name] = value;
  }
  return named;
};

const passShape = /^[A-Za-z0-9_-]{43}$/;

/**
 * The pass this request carried, in whichever header its dialect uses.
 *
 * An Anthropic client sends its key as `x-api-key`, an OpenAI client as
 * `Authorization: Bearer`, and Claude Code sends both. Two different values is
 * not a client Connect can read: it would have to guess which one the caller
 * meant, so it reads neither.
 */
const bearer = (request: IncomingMessage): string | undefined => {
  const header = request.headers.authorization;
  const authorization = typeof header === "string" && /^Bearer [A-Za-z0-9_-]{43}$/.test(header) ? header.slice(7) : undefined;
  const key = request.headers["x-api-key"];
  const apiKey = typeof key === "string" && passShape.test(key) ? key : undefined;
  if (authorization !== undefined && apiKey !== undefined) return authorization === apiKey ? authorization : undefined;
  return authorization ?? apiKey;
};

const readBody = (request: IncomingMessage): Promise<string> => new Promise((resolve, reject) => {
  const chunks: Buffer[] = [];
  let read = 0;
  request.on("data", (chunk: Buffer) => {
    // Counted as it arrives. Measuring the whole body again for every piece
    // would let a caller who sends one byte at a time spend this daemon's time
    // in proportion to the square of what they sent.
    read += chunk.byteLength;
    if (read > maximumRequestBytes) { request.destroy(); reject(new Error("request body exceeded 1 MiB")); return; }
    chunks.push(chunk);
  });
  request.on("end", () => {
    // Read once, at the end, and only if it is text. Decoding as it arrives
    // would put a replacement character where a malformed byte was, and Connect
    // would send the upstream a request the agent never wrote.
    try { resolve(new TextDecoder("utf-8", { fatal: true }).decode(Buffer.concat(chunks))); }
    catch { reject(new Error("the request was not valid text")); }
  });
  request.on("error", reject);
});

/**
 * Refuses work that outlives the time it was given.
 *
 * A call slot is held for as long as the work inside it runs. Anything that can
 * hang, including a read from the credential store, must therefore have an end,
 * or one stalled call would hold a slot for the life of the daemon.
 */
const beforeDeadline = async <T>(work: Promise<T>, ms: number, refusal: EndpointRefusal): Promise<T> => {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(refusal), Math.max(1, ms)); })]);
  } finally {
    clearTimeout(timer);
  }
};

/** Waits until the agent's own connection can take more bytes. */
const waitForRoom = (response: ServerResponse): Promise<void> => new Promise((resolve, reject) => {
  const ready = (): void => { response.off("close", gone); resolve(); };
  const gone = (): void => { response.off("drain", ready); reject(new Error("the agent stopped reading")); };
  response.once("drain", ready);
  response.once("close", gone);
});

/**
 * The upstream call address. The endpoint the owner approved is never
 * rewritten, only extended.
 *
 * The query is the agent's own: Claude Code names the parts of the API it wants
 * in one, and dropping it would send the upstream a call the agent did not
 * write.
 */
const upstreamUrl = (endpoint: string, path: string, search: string): string => `${endpoint.replace(/\/+$/, "")}${path}${search}`;

/**
 * The calls an agent may make, and where each one goes upstream.
 *
 * These are the same conversation in different clothes: one agent asks for a
 * chat completion, one asks for a response, one asks for a message. Connect
 * carries any of them to the endpoint the owner approved and does not rewrite
 * what is inside.
 */
const relayedPaths: Readonly<Record<string, string>> = {
  "/v1/chat/completions": "/chat/completions",
  "/v1/responses": "/responses",
  "/v1/messages": "/messages",
  "/v1/messages/count_tokens": "/messages/count_tokens",
};

/**
 * OpenCode's compatible endpoint speaks chat-completions, while current Codex
 * speaks Responses.  This is the one explicit provider dialect seam: other
 * providers retain their approved wire bytes unchanged.
 */
const responsesNeedChatCompatibility = (connection: ModelConnectionRow, path: string): boolean =>
  connection.provider === "opencode" && path === "/v1/responses";

const responseContent = (value: unknown): string => {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map((part) => typeof part === "object" && part !== null && typeof (part as { text?: unknown }).text === "string" ? (part as { text: string }).text : "").join("");
};

/** Convert the bounded C1 Responses conversation into OpenAI chat-completions. */
const responsesToChat = (asked: Record<string, unknown>): Record<string, unknown> => {
  const messages: unknown[] = [];
  if (typeof asked.instructions === "string" && asked.instructions.length > 0) messages.push({ role: "system", content: asked.instructions });
  const input = typeof asked.input === "string" ? [{ type: "message", role: "user", content: [{ text: asked.input }] }] : Array.isArray(asked.input) ? asked.input : [];
  for (const item of input) {
    if (typeof item !== "object" || item === null) continue;
    const row = item as { type?: unknown; role?: unknown; content?: unknown; call_id?: unknown; name?: unknown; arguments?: unknown; output?: unknown };
    if (row.type === "message") {
      const content = responseContent(row.content);
      if (content.length > 0) messages.push({ role: row.role === "assistant" ? "assistant" : row.role === "developer" ? "system" : "user", content });
    } else if (row.type === "function_call" && typeof row.call_id === "string" && typeof row.name === "string") {
      const namespace = typeof (row as { namespace?: unknown }).namespace === "string" ? (row as { namespace: string }).namespace : undefined;
      messages.push({ role: "assistant", content: null, tool_calls: [{ id: row.call_id, type: "function", function: { name: namespace === undefined ? row.name : `${namespace}__${row.name}`, arguments: typeof row.arguments === "string" ? row.arguments : "" } }] });
    } else if (row.type === "function_call_output" && typeof row.call_id === "string") {
      messages.push({ role: "tool", tool_call_id: row.call_id, content: typeof row.output === "string" ? row.output : JSON.stringify(row.output ?? "") });
    }
  }
  const converted: Record<string, unknown> = { model: asked.model, stream: true, messages };
  if (Array.isArray(asked.tools)) converted.tools = asked.tools.flatMap((tool) => {
    if (typeof tool !== "object" || tool === null) return [];
    const row = tool as { type?: unknown; name?: unknown; description?: unknown; parameters?: unknown; tools?: unknown };
    const functions = row.type === "namespace" && typeof row.name === "string" && Array.isArray(row.tools)
      ? row.tools.map((member) => typeof member === "object" && member !== null ? { ...(member as Record<string, unknown>), name: `${row.name}__${String((member as { name?: unknown }).name ?? "")}` } : member)
      : [row];
    return functions.filter((member) => typeof member === "object" && member !== null && (member as { type?: unknown }).type === "function" && typeof (member as { name?: unknown }).name === "string").map((member) => { const functionRow = member as { name: string; description?: unknown; parameters?: unknown }; return { type: "function", function: { name: functionRow.name, ...(typeof functionRow.description === "string" ? { description: functionRow.description } : {}), parameters: functionRow.parameters ?? { type: "object", properties: {} } } }; });
  });
  if (asked.tool_choice === "auto" || asked.tool_choice === "none" || asked.tool_choice === "required") converted.tool_choice = asked.tool_choice;
  if (typeof asked.tool_choice === "object" && asked.tool_choice !== null && (asked.tool_choice as { type?: unknown }).type === "function" && typeof (asked.tool_choice as { name?: unknown }).name === "string") converted.tool_choice = { type: "function", function: { name: (asked.tool_choice as { name: string }).name } };
  return converted;
};

/** Rebuild a complete Responses SSE turn from the upstream's real chat chunks. */
const chatToResponses = (body: string, asked: Record<string, unknown>): string => {
  const chunks = body.split("\n").filter((line) => line.startsWith("data: ")).flatMap((line) => { try { return [JSON.parse(line.slice(6)) as Record<string, unknown>]; } catch { return []; } });
  const first = chunks.find((chunk) => typeof chunk.id === "string");
  const id = typeof first?.id === "string" ? first.id : `resp_${randomBytes(12).toString("hex")}`;
  const created = typeof first?.created === "number" ? first.created : Math.floor(Date.now() / 1000);
  let sequence = 0;
  const event = (type: string, value: Record<string, unknown>): string => `event: ${type}\ndata: ${JSON.stringify({ type, sequence_number: ++sequence, ...value })}\n\n`;
  const base = { id, object: "response", created_at: created, background: false, error: null, model: asked.model, output: [] as unknown[] };
  let output = event("response.created", { response: { ...base, status: "in_progress" } }) + event("response.in_progress", { response: { ...base, status: "in_progress" } });
  let text = ""; let callId: string | undefined; let callName = ""; let argumentsText = ""; let callIndex = 0;
  for (const chunk of chunks) {
    const choices = Array.isArray(chunk.choices) ? chunk.choices : [];
    for (const choice of choices) {
      if (typeof choice !== "object" || choice === null) continue;
      const delta = (choice as { delta?: unknown }).delta;
      if (typeof delta !== "object" || delta === null) continue;
      const row = delta as { content?: unknown; tool_calls?: unknown };
      if (typeof row.content === "string") text += row.content;
      if (Array.isArray(row.tool_calls)) for (const call of row.tool_calls) if (typeof call === "object" && call !== null) {
        const value = call as { id?: unknown; index?: unknown; function?: { name?: unknown; arguments?: unknown } };
        if (typeof value.id === "string") callId = value.id;
        if (typeof value.function?.name === "string") callName = value.function.name;
        if (typeof value.function?.arguments === "string") argumentsText += value.function.arguments;
        if (typeof value.index === "number") callIndex = value.index;
      }
    }
  }
  if (callId !== undefined) {
    const namespace = Array.isArray(asked.tools) ? asked.tools.flatMap((tool) => typeof tool === "object" && tool !== null && (tool as { type?: unknown }).type === "namespace" && typeof (tool as { name?: unknown }).name === "string" && Array.isArray((tool as { tools?: unknown }).tools) ? [{ name: (tool as { name: string }).name, members: (tool as { tools: unknown[] }).tools }] : []).find((entry) => callName.startsWith(`${entry.name}__`)) : undefined;
    const returnedName = namespace === undefined ? callName : callName.slice(namespace.name.length + 2);
    const item = { id: `fc_${callId}`, type: "function_call", call_id: callId, name: returnedName, ...(namespace === undefined ? {} : { namespace: namespace.name }), status: "in_progress", arguments: "" };
    output += event("response.output_item.added", { output_index: callIndex, item });
    output += event("response.function_call_arguments.delta", { output_index: callIndex, item_id: item.id, call_id: callId, delta: argumentsText });
    const done = { ...item, name: returnedName, ...(namespace === undefined ? {} : { namespace: namespace.name }), status: "completed", arguments: argumentsText };
    output += event("response.function_call_arguments.done", { output_index: callIndex, item_id: item.id, call_id: callId, name: returnedName, ...(namespace === undefined ? {} : { namespace: namespace.name }), arguments: argumentsText });
    output += event("response.output_item.done", { output_index: callIndex, item: done });
    output += event("response.completed", { response: { ...base, status: "completed", output: [done], tools: asked.tools, tool_choice: asked.tool_choice } });
    return output;
  }
  const item = { id: `msg_${id}`, type: "message", role: "assistant", status: "in_progress", content: [] as unknown[] };
  output += event("response.output_item.added", { output_index: 0, item });
  output += event("response.content_part.added", { output_index: 0, item_id: item.id, content_index: 0, part: { type: "output_text", text: "", annotations: [] } });
  output += event("response.output_text.delta", { output_index: 0, item_id: item.id, content_index: 0, delta: text });
  const done = { ...item, status: "completed", content: [{ type: "output_text", text, annotations: [] }] };
  output += event("response.output_text.done", { output_index: 0, item_id: item.id, content_index: 0, text });
  output += event("response.content_part.done", { output_index: 0, item_id: item.id, content_index: 0, part: done.content[0] });
  output += event("response.output_item.done", { output_index: 0, item: done });
  return output + event("response.completed", { response: { ...base, status: "completed", output: [done], tools: asked.tools, tool_choice: asked.tool_choice } });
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

/**
 * The headers an agent may have carried upstream, by name.
 *
 * Anthropic refuses a call with no version, and an agent names the parts of the
 * API it expects. Both belong to the request the agent wrote. Nothing else the
 * agent sent is passed on: a header Connect does not know the meaning of is a
 * header it cannot say is safe to repeat to the upstream.
 */
const carriedHeaders = ["anthropic-version", "anthropic-beta"] as const;

/** Asking what a message would cost is not a model answering it. */
const countsTokensOnly = (path: string): boolean => path === "/v1/messages/count_tokens";

/** One call an agent asked for, as it goes upstream. */
interface UpstreamCallV1 {
  readonly connection: ModelConnectionRow;
  /** The upstream path, already mapped from the path the agent asked for. */
  readonly path: string;
  /** The query the agent wrote, carried whole or not at all. */
  readonly search: string;
  readonly body: string;
  /** The named headers of the agent's own request that go with it. */
  readonly carried: Readonly<Record<string, string>>;
  /** True when the owner's key goes as `x-api-key` rather than `Authorization`. */
  readonly anthropic: boolean;
}

/** Where an arriving answer is written as it arrives. */
interface Relay {
  head(status: number, contentType: string): void;
  /** False when the agent's connection cannot take more for now. */
  chunk(bytes: Buffer): boolean;
  drain(): Promise<void>;
}

/**
 * What the file holding the served address had to say.
 *
 * A missing record and an unreadable one are not the same answer. Nothing was
 * ever written means no agent can be holding an address from this daemon. A
 * record this daemon cannot read means an agent may well be holding one, and
 * this daemon cannot say it is the address it is now serving on.
 */
type AddressRecord =
  | { readonly kind: "none" }
  | { readonly kind: "lost" }
  | { readonly kind: "port"; readonly port: number };

/** A record is a port number in a line of text. Anything larger is not one. */
const addressRecordLimit = 4096;

/** The port this daemon served on last, when one was written and is usable. */
const rememberedPort = (file: string | undefined): AddressRecord => {
  if (file === undefined) return { kind: "none" };
  let handle: number;
  try {
    // Opened without following a link and without waiting. The only file this
    // daemon reads here is the file it wrote itself. A link put in its place
    // names somewhere else, and a pipe put there would hold this start open for
    // as long as nobody writes to it, which is to say for as long as it is left.
    handle = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    // Not there at all is the one case where nothing was kept, so nothing was
    // lost. Every other refusal is a record this daemon cannot read.
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? { kind: "none" } : { kind: "lost" };
  }
  try {
    const held = fstatSync(handle);
    // Read only after it is known to be a plain file of a few bytes, so a pipe
    // that never ends or a large file cannot be read into memory here.
    if (!held.isFile() || held.size > addressRecordLimit) return { kind: "lost" };
    const port = (JSON.parse(readFileSync(handle, "utf8")) as { readonly port?: unknown }).port;
    // Below 1024 needs privilege this daemon does not have and must never ask
    // for, so such a number is not a record this daemon can have written.
    return typeof port === "number" && Number.isInteger(port) && port >= 1024 && port <= 65_535
      ? { kind: "port", port }
      : { kind: "lost" };
  } catch { return { kind: "lost" }; }
  finally { closeSync(handle); }
};

/**
 * Writes the served address whole or not at all.
 *
 * A half written file would read back as a lost address, which would send the
 * next start to a new port and break every attached agent. The rename is the
 * commit. A failure is thrown, never swallowed: the caller decides what to do
 * about an address it cannot write down, and it does not carry on serving on
 * one no later start will ask for.
 */
const rememberPort = (file: string | undefined, port: number): void => {
  if (file === undefined) return;
  mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
  // A name nobody else can guess, made only if it is not already there, so a
  // file laid in the way beforehand is neither written through nor followed.
  const beside = `${file}.tmp-${randomBytes(12).toString("hex")}`;
  try {
    // Flushed before the rename, so a machine that stops right after it does
    // not come back to a name that points at nothing.
    writeFileSync(beside, `${JSON.stringify({ port })}\n`, { mode: 0o600, flag: "wx", flush: true });
    renameSync(beside, file);
    // The new name is flushed as well. Without this a machine that stops right
    // after the rename can come back to the contents but not the name, which
    // reads as a lost address and sends the next start to a new port. That is
    // the very outcome this file exists to prevent.
    //
    // A flush that fails is raised, not swallowed. Reporting a name written
    // down when it may not be is the failure this whole function is here to
    // avoid, and the caller gives the socket back rather than serve on an
    // address no later start may ask for. This is ordinary filesystem crash
    // consistency: it does not promise anything about a drive's own cache.
    const folder = openSync(dirname(file), "r");
    try { fsyncSync(folder); } finally { closeSync(folder); }
  } catch (error) {
    // Sweeping up may itself be refused, in the very case that brought us here.
    // The failure to report is the one the caller asked about, not this one.
    try { rmSync(beside, { force: true }); } catch { throw error; }
    throw error;
  }
};

/**
 * Takes one address, and says whether it could be had.
 *
 * A port another program holds is an answer, not a failure: the caller then
 * takes a free one. Anything else is thrown, because a daemon that cannot bind
 * loopback at all must not carry on as though it had.
 */
const bindLoopback = async (server: Server, port: number): Promise<boolean> =>
  await new Promise<boolean>((resolve, reject) => {
    const refused = (error: NodeJS.ErrnoException): void => {
      server.off("listening", ready);
      if (error.code === "EADDRINUSE" || error.code === "EACCES") resolve(false);
      else reject(error);
    };
    const ready = (): void => { server.off("error", refused); resolve(true); };
    server.once("error", refused);
    server.once("listening", ready);
    server.listen(port, "127.0.0.1");
  });

export const startModelEndpoint = async ({ database, credentials, grants, catalogue, witness, addressFile }: ModelEndpointOptions): Promise<ModelEndpoint> => {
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
  let reading = 0;

  /** The settled connection that serves this model, and the model's own name. */
  const servingConnection = (model: string): ModelConnectionRow | undefined => {
    const offered = listCatalogueModels(database).find((row) => row.operationKey === model);
    if (offered === undefined) return undefined;
    return listModelConnections(database).find((row) => row.connectionId === offered.connectionId && row.generation === offered.connectionGeneration && row.lifecycleState === "connected" && row.enabled);
  };

  const forward = async (call: UpstreamCallV1, token: string | undefined, stop: AbortController, relay?: Relay): Promise<{ status: number; body: string }> => {
    const connection = call.connection;
    // The pass is read again here, immediately before the owner's key is. A
    // pass that was live when the request arrived may have ended while the
    // request was still being sent, and the key must not be spent on an
    // authority that has already run out.
    const lease = grants.remainingMs(token);
    if (lease <= 0) throw new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant");
    const stale = new EndpointRefusal(401, "This request's Connect grant ended before the call went out.", "invalid_grant");
    const secret = connection.credentialKind === "api_key" && connection.credentialLocator !== undefined
      ? await beforeDeadline(credentials.read(credentialLocator(connection.connectionId, "api_key", connection.generation)), Math.min(credentialReadMs, lease), stale)
      : undefined;
    // Reading the key took time out of the same pass. What is left of it now,
    // not what was left before, is what this call may have.
    const left = grants.remainingMs(token);
    if (left <= 0) throw stale;
    // A key only travels where nothing in between can read it or answer in the
    // upstream's name. On this machine that is loopback; anywhere else it is
    // HTTPS, or the call does not go.
    if (secret !== undefined && !mayCarryCredential(connection.endpoint)) {
      throw new EndpointRefusal(502, "This model address cannot carry your key safely, so Connect did not call it.", "insecure_endpoint");
    }
    // Nothing the upstream says reaches the agent unread. An upstream that
    // echoes the request it received would hand the owner's key straight back
    // through the one place built to keep it.
    const guard = createStreamGuard(secret);
    let fault: string | undefined;
    let streamed = false;
    let answer;
    // A pass can be given back before it runs out, and an upstream that has
    // gone quiet gives Connect nothing to notice that on. So the pass is read
    // on a clock of its own for as long as the call is out, and a call whose
    // authority has gone ends then, not when the next byte happens to arrive.
    const watch = setInterval(() => { if (grants.remainingMs(token) <= 0) { fault = "grant"; stop.abort(); } }, grantWatchMs);
    watch.unref();
    try {
      answer = await sendOutbound({
        url: upstreamUrl(connection.endpoint, call.path, call.search),
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: relay === undefined ? "application/json" : "text/event-stream",
          // The agent's own named headers go first, so nothing it sends can
          // stand in place of the credential Connect adds.
          ...call.carried,
          ...(secret === undefined ? {} : call.anthropic ? { "x-api-key": secret } : { authorization: `Bearer ${secret}` }),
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
            const type = allowedContentType(upstream["content-type"]);
            // Only these two forms are passed on, and only by name. A type the
            // upstream chooses is a type the upstream controls.
            if (type === undefined) { fault = "form"; stop.abort(); return; }
            // An upstream may answer a request to stream with the whole answer
            // at once, and several do. That is a whole answer, not a stream cut
            // short, so the end marker is looked for only when a stream is what
            // arrived. An agent given a broken connection here simply asks
            // again, and again, and never gets an answer at all.
            streamed = type.startsWith("text/event-stream");
            relay.head(status, type);
          },
          chunk: (bytes) => {
            // The pass is read again with every piece that arrives. A stream
            // admitted on a live pass must not keep spending the owner's key
            // after that pass has gone: a launcher killed part way through an
            // answer ends its agent's authority at that moment, not five
            // minutes later.
            if (grants.remainingMs(token) <= 0) { fault = "grant"; stop.abort(); return true; }
            if (!guard.accepts(bytes)) { fault = "key"; stop.abort(); return true; }
            return relay.chunk(bytes);
          },
          drain: relay.drain,
          // An upstream may hold a finished stream open. The answer is whole,
          // so nothing is gained by waiting for a close that may never come.
          done: () => guard.complete(),
        },
      });
    } catch (error) {
      if (fault === "grant") throw new EndpointRefusal(401, "This request's Connect grant ended while the model was answering.", "invalid_grant");
      if (fault === "key") throw new EndpointRefusal(502, "The model's answer carried your key back, so Connect stopped it.", "upstream_unsafe");
      if (fault === "form") throw new EndpointRefusal(502, "The model answered in a form Connect does not pass on.", "upstream_unsafe");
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

  /**
   * Passes a streamed answer straight through to the agent.
   *
   * An answer that fails after it has started cannot be taken back, and a half
   * answer that ends cleanly reads as a whole one. So a failure part way
   * through breaks the connection instead: the agent sees the truth.
   */
  const relayAnswer = async (response: ServerResponse, call: UpstreamCallV1, token: string | undefined, stop: AbortController, watch: ReturnType<typeof createRefusalWatch>): Promise<number | undefined> => {
    // The status the upstream gave, and nothing else, is what this reports. A
    // model that refuses in a tidy stream of events is still a model that
    // refused, and calling that an answer would let Connect tell an owner
    // their agent is working when it is not.
    let given: number | undefined;
    try {
      await forward(call, token, stop, {
        head: (status, contentType) => {
          given = status;
          response.writeHead(status, { "content-type": contentType, "cache-control": "no-store", "x-content-type-options": "nosniff" });
        },
        chunk: (bytes) => { watch.read(bytes); return response.write(bytes); },
        drain: () => waitForRoom(response),
      });
      response.end();
      return given;
    } catch (error) {
      if (given !== undefined) response.destroy();
      else if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
      else send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
      return undefined;
    }
  };

  const server: Server = createServer({ maxHeaderSize: 16 * 1024, requireHostHeader: true }, (request, response) => {
    // Counted here, before a single byte of the body is read. A caller who
    // opens more requests than this endpoint will serve is told so straight
    // away rather than after Connect has held a megabyte for each of them.
    if (reading >= maximumRequestsAtOnce) { send(response, 503, failure("Connect is reading as many requests as it can. Ask again in a moment.", "too_many_calls")); return; }
    reading += 1;
    response.once("close", () => { reading -= 1; });
    void (async () => {
      // Only the address this endpoint listens on may reach it. A page in a
      // browser that resolves some other name to this port is not this endpoint.
      if (request.headers.host !== new URL(origin).host) { send(response, 400, failure("This is not the address Connect serves.", "invalid_host")); return; }
      const askedUrl = new URL(request.url ?? "/", origin);
      const path = askedUrl.pathname;

      // How to get a pass is not itself a secret, and a caller who cannot ask
      // has no way to start.
      if (discoveryPaths.has(path) && request.method === "GET") {
        send(response, 200, {
          resource: `${origin}${toolPath}`,
          resource_name: "Enclavis Connect",
          bearer_methods_supported: ["header"],
          authorization_servers: [],
          // The pass comes from the owner's own machine, over the control
          // socket only they can reach. There is no authorization server.
          token_command: "enclavis-connect token",
        });
        return;
      }

      const token = bearer(request);
      if (!grants.holds(token)) {
        // A tool client is told where to ask, in the words its protocol uses.
        const advertise = path === toolPath ? { "www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource"` } : {};
        const body = JSON.stringify(failure("This request carried no live Connect grant.", "invalid_grant"));
        response.writeHead(401, { ...headers, ...advertise, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      if (path === toolPath && request.method === "POST") {
        let message: unknown;
        try { message = JSON.parse(await readBody(request)) as unknown; }
        catch { send(response, 400, { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Connect could not read that message." } }); return; }
        // The pass is read again now the body is here. A request may be sent
        // slowly enough that the pass it arrived with has since ended, and work
        // done after that is work nobody authorized.
        if (!grants.holds(token)) { send(response, 401, { jsonrpc: "2.0", id: null, error: { code: -32001, message: "This request's Connect grant ended before its message arrived." } }); return; }
        // A tool call holds a socket to the source while it runs, exactly as a
        // model call does, so the same bound answers both.
        if (carrying >= maximumCallsAtOnce) { send(response, 503, { jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect is carrying as many calls as it can. Ask again in a moment." } }); return; }
        carrying += 1;
        let answer: McpAnswer;
        try {
          // Every agent at this address is one caller for now. Telling them
          // apart is the attachment's job, and no part of a pass belongs in a
          // call's stored identity. What is left of that pass is the time the
          // call has: authority ends when the pass does.
          answer = await answerMcpMessage(catalogue, sourceNames(), "local-agent", message, grants.remainingMs(token));
        } finally {
          carrying -= 1;
        }
        // Two things count as an agent reaching a tool: a tool that ran and
        // answered, and a listing that carried that tool by name.
        //
        // The listing counts because every agent fetches it as its session
        // starts, and no agent can be made to call a tool on demand: whether it
        // calls one is its model's choice. So a listing is the one moment an
        // agent's own process reliably proves it can reach this address with
        // its pass. It is the weaker of the two claims, and it is the claim
        // Connect makes when it attaches: this agent reached Connect and was
        // given this tool. It is not a claim that the tool ran.
        //
        // A greeting or a refusal counts as neither.
        const answered = answer.status >= 200 && answer.status <= 299 && !refuses(answer.value);
        const calledTool = asks(message, "tools/call") ? toolNamed(message) : undefined;
        if (answered && calledTool !== undefined) witness?.saw(token, "tool", calledTool);
        if (answered && asks(message, "tools/list")) for (const listed of toolsListed(answer.value)) witness?.saw(token, "tool", listed);
        if (answer.value === undefined) { response.writeHead(202, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": 0 }); response.end(); return; }
        const body = JSON.stringify(answer.value);
        response.writeHead(answer.status, { ...headers, "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      // Every answer here comes back on the call that asked for it. A client
      // that opens a stream to wait for messages Connect never sends is told
      // so, in the words its protocol uses, rather than told there is nothing
      // at this address.
      if (path === toolPath && (request.method === "GET" || request.method === "DELETE")) {
        const body = JSON.stringify({ jsonrpc: "2.0", id: null, error: { code: -32000, message: "Connect answers on the request that asked. It holds no stream open." } });
        response.writeHead(405, { ...headers, allow: "POST", "mcp-protocol-version": mcpProtocolVersion, "content-length": Buffer.byteLength(body) });
        response.end(body);
        return;
      }

      if (path === "/v1/models" && request.method === "GET") {
        const models = listCatalogueModels(database).map((row) => ({ id: row.operationKey, object: "model", owned_by: "enclavis-connect" }));
        send(response, 200, { object: "list", data: models });
        return;
      }

      const upstreamPath = relayedPaths[path];
      if (upstreamPath !== undefined && request.method === "POST") {
        let asked: Record<string, unknown>;
        try { asked = JSON.parse(await readBody(request)) as Record<string, unknown>; }
        catch { send(response, 400, failure("Connect could not read that request.", "invalid_request")); return; }
        const model = typeof asked.model === "string" ? asked.model : undefined;
        if (model === undefined) { send(response, 400, failure("Name the model to use.", "invalid_request")); return; }
        const connection = servingConnection(model);
        if (connection === undefined) { send(response, 404, failure("No connected model of that name.", "unknown_model")); return; }
        if (carrying >= maximumCallsAtOnce) { send(response, 503, failure("Connect is carrying as many model calls as it can. Ask again in a moment.", "too_many_calls")); return; }
        // An agent that walks away must not leave a call running upstream in
        // its name, so its going stops the call it started.
        const stop = new AbortController();
        const halt = (): void => { if (!response.writableEnded) stop.abort(); };
        response.once("close", halt);
        const compatibility = responsesNeedChatCompatibility(connection, path);
        const call: UpstreamCallV1 = {
          connection,
          path: compatibility ? "/chat/completions" : upstreamPath,
          search: askedUrl.search,
          body: JSON.stringify(compatibility ? responsesToChat(asked) : asked),
          carried: carriedFrom(request),
          anthropic: anthropicDialect(path),
        };
        // A price is not an answer, so asking one proves nothing about whether
        // this agent can reach a model.
        const counted = countsTokensOnly(path);
        carrying += 1;
        try {
          if (compatibility) {
            const answer = await forward(call, token, stop);
            if (!counted && answer.status >= 200 && answer.status <= 299 && !bodyRefuses(answer.body)) witness?.saw(token, "model", model);
            const body = chatToResponses(answer.body, asked);
            response.writeHead(answer.status, { "content-type": "text/event-stream", "cache-control": "no-store", "x-content-type-options": "nosniff" });
            response.end(body);
            return;
          }
          if (asked.stream === true) {
            const watch = createRefusalWatch();
            const relayed = await relayAnswer(response, call, token, stop, watch);
            // Recorded on the same rule as an answer that arrives whole: the
            // upstream said yes, in the status and in what it then sent.
            if (!counted && relayed !== undefined && relayed >= 200 && relayed <= 299 && !watch.refused()) witness?.saw(token, "model", model);
            return;
          }
          const answer = await forward(call, token, stop);
          // Recorded only for an answer the agent actually received, because
          // this is the evidence an attachment is judged on. An upstream that
          // reports a failure under a 200 has not answered the agent.
          if (!counted && answer.status >= 200 && answer.status <= 299 && !bodyRefuses(answer.body)) witness?.saw(token, "model", model);
          sendRaw(response, answer.status, answer.body);
        } catch (error) {
          // What the upstream said is never invented here. The agent is told the
          // call did not complete rather than handed an answer nobody gave.
          if (error instanceof EndpointRefusal) send(response, error.status, failure(error.plain, error.kind));
          else send(response, 502, failure("The model did not answer.", "upstream_unavailable"));
        } finally {
          carrying -= 1;
          response.off("close", halt);
        }
        return;
      }

      send(response, 404, failure("Connect does not serve that.", "not_found"));
    })().catch(() => { if (!response.headersSent) send(response, 500, failure("Connect could not answer that.", "internal")); });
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
  const wanted = record.kind === "port" ? record.port : undefined;
  const kept = wanted !== undefined && await bindLoopback(server, wanted);
  const giveBack = async (): Promise<void> => { await new Promise<void>((resolve) => server.close(() => resolve())); };
  if (!kept && !(await bindLoopback(server, 0))) throw new Error("connectd could not open the agent model endpoint");
  const address = server.address();
  if (address === null || typeof address === "string") { await giveBack(); throw new Error("connectd could not open the agent model endpoint"); }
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
    moved: record.kind === "lost" || (wanted !== undefined && address.port !== wanted),
    close: () => new Promise<void>((resolve, reject) => { server.closeAllConnections(); server.close((error) => (error ? reject(error) : resolve())); }),
  };
};
