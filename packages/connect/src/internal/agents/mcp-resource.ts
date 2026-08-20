import type { Catalogue } from "../../catalogue/index.js";
import type { ResourceAddressV1, ResourceSummaryV1 } from "../../contracts/types.js";

/**
 * The one tool address an attached agent points at.
 *
 * An agent already knows how to speak MCP, so Connect answers as one server
 * holding every tool the owner has connected. The agent's configuration names
 * this address and nothing else: adding or removing a source behind it changes
 * what the agent can do without rewriting a line of that configuration.
 *
 * This speaks streamable HTTP without a session. There is one address, one
 * message per POST, and no state to carry between calls, so there is no session
 * to expire, leak or confuse after a restart.
 */
export const mcpProtocolVersion = "2025-06-18";
const serverName = "Enclavis Connect";
const serverVersion = "0.1.0";
const maximumToolNameLength = 128;

export interface McpAnswer {
  readonly status: number;
  /** Nothing to say. A notification is acknowledged and that is all. */
  readonly value?: unknown;
}

/** All a name needs to know about a tool: which source offers it, and what that source calls it. */
export interface ToolAddressed {
  readonly address: { readonly connectionId: string; readonly operationKey: string };
}

interface Named<T> { readonly name: string; readonly item: T }

const asRecord = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Everything outside the character set an agent may use in a tool name. */
const slug = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 48);

/**
 * The piece of a tool name that says which source it came from.
 *
 * The owner's own name for the source, because that is the name the window
 * shows them. Where the owner gave two sources the same name, a piece of each
 * connection's identifier joins both of them: a name that reads badly still
 * reaches its tool, and a tool with no name reaches nothing.
 */
const sourcePrefixes = (items: readonly ToolAddressed[], sourceNames: ReadonlyMap<string, string>): ReadonlyMap<string, string> => {
  const sharing = new Map<string, Set<string>>();
  for (const item of items) {
    const id = item.address.connectionId;
    const named = slug(sourceNames.get(id) ?? "") || "source";
    const already = sharing.get(named) ?? new Set<string>();
    already.add(id);
    sharing.set(named, already);
  }
  const prefixes = new Map<string, string>();
  for (const [named, ids] of sharing) for (const id of ids) prefixes.set(id, ids.size > 1 ? `${named}-${id.slice(0, 8)}` : named);
  return prefixes;
};

/** A name an agent's client is able to send. */
const nameable = (candidate: string): boolean => /^[A-Za-z0-9_-]+$/.test(candidate) && candidate.length <= maximumToolNameLength;

/**
 * The name each tool answers to here.
 *
 * A tool keeps the name its own source gave it, because that is the name the
 * agent's training and the owner's documentation both use. Two sources offering
 * the same name is the one case that cannot stand, so in that case, and only
 * then, both are qualified by their source.
 *
 * The source is what qualifies them, never the tool's own display name. Two
 * sources offering the same tool give it the same display name, so that name
 * separates nothing, and one of the two would answer to nothing at all.
 *
 * Two promises hold whatever the tools are called. Every tool gets a name: a
 * last resort name reads poorly, but the listing carries the tool's own title
 * and description beside it, and a poorly reading name still reaches its tool
 * while a missing one reaches nothing. And the same set of tools gets the same
 * names every time, whatever order they arrived in, so a name an agent listed
 * still reaches the tool it listed when the agent calls it.
 */
export const agentToolNames = <T extends ToolAddressed>(items: readonly T[], sourceNames: ReadonlyMap<string, string>): readonly Named<T>[] => {
  // Named in a settled order, so the same set of tools is named the same way
  // however the catalogue handed it over. The names are decided here; the agent
  // is still shown the tools in the order they arrived.
  const order = items.map((_, slot) => slot).sort((left, right) =>
    items[left].address.connectionId.localeCompare(items[right].address.connectionId)
    || items[left].address.operationKey.localeCompare(items[right].address.operationKey)
    || left - right);
  const offering = new Map<string, Set<string>>();
  for (const item of items) {
    const sources = offering.get(item.address.operationKey) ?? new Set<string>();
    sources.add(item.address.connectionId);
    offering.set(item.address.operationKey, sources);
  }
  const prefixes = sourcePrefixes(items, sourceNames);
  const used = new Set<string>();
  // The last resort. Numbered rather than named, and always a number nothing
  // else has taken, so there is one of these free for every tool left to name.
  let seat = 0;
  const freeSeat = (): string => {
    while (used.has(`tool-${seat.toString(36)}`)) seat += 1;
    return `tool-${seat.toString(36)}`;
  };
  const names: string[] = [];
  for (const slot of order) {
    const item = items[slot];
    const plain = item.address.operationKey;
    const qualified = `${prefixes.get(item.address.connectionId) ?? "source"}__${plain}`;
    // The plain name where it is the only one of its name, its source's name
    // where it is not, and the connection's own identifier where even that is
    // taken. Where none of the three can be sent or none is free, a numbered
    // name, because a tool an agent cannot reach is the one outcome ruled out.
    const name = [(offering.get(plain)?.size ?? 0) > 1 ? qualified : plain, qualified, `${item.address.connectionId}__${plain}`]
      .find((candidate) => nameable(candidate) && !used.has(candidate)) ?? freeSeat();
    used.add(name);
    names[slot] = name;
  }
  return items.map((item, slot) => ({ name: names[slot], item }));
};

/** How many pages of tools this surface will follow before it says it cannot finish. */
const mostToolPages = 64;

/**
 * Every connected tool, as one list.
 *
 * A page is not the answer. Naming tools a page at a time would give the same
 * tool a different name depending on which page its twin landed on, and
 * answering with one page would tell an agent that the tools it cannot see do
 * not exist. Both are silent losses, so the pages are followed and joined here
 * and the naming happens once, over all of them.
 *
 * A catalogue that never stops handing out cursors is refused rather than
 * truncated, because a short list an agent believes is complete is worse than
 * an answer that says it failed.
 */
const everyTool = async (catalogue: Catalogue): Promise<{ readonly items: readonly ResourceSummaryV1[]; readonly authorityRevision: number } | undefined> => {
  const items: ResourceSummaryV1[] = [];
  let cursor: string | undefined;
  let authorityRevision = 0;
  for (let page = 0; page < mostToolPages; page += 1) {
    const answer = await catalogue.search({ resourceKind: "tool", ...(cursor === undefined ? {} : { cursor }) });
    items.push(...answer.items);
    authorityRevision = answer.authorityRevision;
    if (answer.nextCursor === null) return { items, authorityRevision };
    cursor = answer.nextCursor;
  }
  return undefined;
};

const error = (id: unknown, code: number, message: string): McpAnswer =>
  ({ status: 200, value: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } });

const result = (id: unknown, value: Record<string, unknown>): McpAnswer =>
  ({ status: 200, value: { jsonrpc: "2.0", id: id ?? null, result: value } });

/** A message an agent could not have meant, answered as text it can act on. */
const toolTrouble = (id: unknown, message: string): McpAnswer =>
  result(id, { content: [{ type: "text", text: message }], isError: true });

/**
 * `budgetMs` is what is left of the pass the caller sent. Every call this
 * message starts finishes inside it, because authority to act ends when the
 * pass does, and a call still running upstream is still acting.
 */
export const answerMcpMessage = async (catalogue: Catalogue, sourceNames: ReadonlyMap<string, string>, attachmentId: string, message: unknown, budgetMs?: number): Promise<McpAnswer> => {
  const envelope = asRecord(message);
  if (envelope === undefined || envelope.jsonrpc !== "2.0" || typeof envelope.method !== "string") return error(asRecord(message)?.id, -32600, "Connect could not read that message.");
  const id = envelope.id;
  const method = envelope.method;
  const params = asRecord(envelope.params) ?? {};

  if (method === "initialize") {
    // The version the agent asked for is answered with the one this server
    // speaks. An agent that cannot speak it will say so and stop.
    return result(id, { protocolVersion: mcpProtocolVersion, capabilities: { tools: { listChanged: false } }, serverInfo: { name: serverName, version: serverVersion } });
  }
  // A notification carries no identifier and expects no answer.
  if (id === undefined || id === null) return { status: 202 };
  if (method === "ping") return result(id, {});

  // Codex probes these optional lists while it is loading an MCP server even
  // when the server advertises tools only.  An empty, well-formed answer says
  // exactly that Connect has no resources; a method-not-found answer makes
  // Codex retain the connection but drop its otherwise usable tool catalogue.
  if (method === "resources/list") return result(id, { resources: [], nextCursor: undefined });
  if (method === "resources/templates/list") return result(id, { resourceTemplates: [], nextCursor: undefined });

  if (method === "tools/list") {
    const page = await everyTool(catalogue);
    if (page === undefined) return error(id, -32603, "Connect could not read the whole list of connected tools, so it is not answering with part of it.");
    const tools = [];
    for (const { name, item } of agentToolNames(page.items, sourceNames)) {
      const described = await catalogue.describe(item.address, page.authorityRevision);
      if (described.status !== "available") continue;
      tools.push({ name, title: item.label, description: item.description, inputSchema: described.inputSchema });
    }
    return result(id, { tools, nextCursor: undefined });
  }

  if (method === "tools/call") {
    const asked = typeof params.name === "string" ? params.name : undefined;
    // Arguments that are not an object are refused rather than replaced with
    // none. A tool called with no arguments may do something broader than the
    // caller asked for, and the caller would never learn its input was dropped.
    const input = params.arguments === undefined ? {} : asRecord(params.arguments);
    if (asked === undefined) return error(id, -32602, "Name the tool to call.");
    if (input === undefined) return error(id, -32602, "The arguments must be an object.");
    const page = await everyTool(catalogue);
    if (page === undefined) return error(id, -32603, "Connect could not read the whole list of connected tools, so it cannot say which one this is.");
    const found = agentToolNames(page.items, sourceNames).find((one) => one.name === asked);
    if (found === undefined) return error(id, -32602, `No connected tool is named ${asked}.`);
    const address: ResourceAddressV1 = found.item.address;
    const outcome = await catalogue.invoke({
      schema: "InvocationRequestV1",
      // The agent's own identifier for this call, where it gave one. Two calls
      // with the same identifier and the same content are the same call.
      clientRequestId: typeof id === "string" || typeof id === "number" ? `mcp-${String(id)}` : "mcp",
      attachmentId,
      address,
      catalogueRevision: page.authorityRevision,
      input,
    }, budgetMs);
    if (outcome.status === "completed") {
      if (outcome.output.kind !== "inline_json") return toolTrouble(id, "The tool answered with something too large to return here.");
      const answered = asRecord(JSON.parse(outcome.output.canonicalJson));
      // What the source said is passed on as it said it.
      return answered === undefined ? toolTrouble(id, "The tool answered with something this address cannot pass on.") : result(id, answered);
    }
    if (outcome.status === "effect_unknown") {
      // The most dangerous answer to get wrong. An agent told "failed" will try
      // again, and the tool may have already done what it was asked.
      return toolTrouble(id, "The call was sent and the answer was lost. It may have run. Check before asking again.");
    }
    // Nothing here waits for the owner yet. When it does, this is where the
    // agent learns it is waiting rather than being told the call failed.
    if (outcome.status === "continuation") return toolTrouble(id, "This call is waiting for the owner to decide in Connect.");
    if (outcome.reason === "permission_denied") return error(id, -32001, outcome.message);
    if (outcome.reason === "stale_address") return error(id, -32002, `${outcome.message} Ask for the tool list again.`);
    if (outcome.reason === "invalid_request") return error(id, -32602, outcome.message);
    return toolTrouble(id, outcome.message);
  }

  return error(id, -32601, `Connect does not answer ${method}.`);
};
