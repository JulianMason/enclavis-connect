import { createHash } from "node:crypto";
import type { Catalogue } from "../../catalogue/index.js";
import type { InvocationOutcomeV1, ResourceAddressV1 } from "../../contracts/types.js";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { completeInputByElicitation, type Elicit } from "./mcp-elicitation.js";
import { proposalFrom } from "../../catalogue/built-tools.js";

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
 * to expire, leak or confuse after a restart. A client that declared
 * elicitation may be asked for a missing input on the stream of the call that
 * needs it. An approval is never asked here: the owner answers it in Connect.
 */
export const mcpProtocolVersion = "2025-06-18";
const serverName = "Enclavis Connect";
const serverVersion = "0.1.0";
const maximumToolNameLength = 128;

/** The closed capability that names one catalogue resource. */
const resourceAddressSchema = {
  type: "object",
  required: ["schema", "authorityId", "connectionId", "connectionGeneration", "resourceKind", "operationKey"],
  properties: {
    schema: { enum: ["ResourceAddressV1"] },
    authorityId: { enum: ["local", "enclavis"] },
    connectionId: { type: "string", minLength: 1 },
    connectionGeneration: { type: "integer", minimum: 1 },
    resourceKind: { enum: ["model", "tool"] },
    operationKey: { type: "string", minLength: 1 },
  },
  additionalProperties: false,
} as const;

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

const error = (id: unknown, code: number, message: string): McpAnswer =>
  ({ status: 200, value: { jsonrpc: "2.0", id: id ?? null, error: { code, message } } });

const result = (id: unknown, value: Record<string, unknown>): McpAnswer =>
  ({ status: 200, value: { jsonrpc: "2.0", id: id ?? null, result: value } });

/** A message an agent could not have meant, answered as text it can act on. */
const toolTrouble = (id: unknown, message: string): McpAnswer =>
  result(id, { content: [{ type: "text", text: message }], isError: true });

/** The deliberately small vocabulary every attached agent learns once. */
const catalogueTools = [
  { name: "search", description: "Search the Enclavis Connect catalogue. Returns authority-qualified addresses and the catalogue revision they belong to. Use text for discovery; omit sourceLabel unless the exact configured label is known or copied from a previous result. When the exact configured label is known, pass it verbatim as sourceLabel.", inputSchema: { type: "object", properties: { text: { type: "string" }, resourceKind: { enum: ["model", "tool"] }, sourceLabel: { type: "string" }, cursor: { type: "string" } }, additionalProperties: false } },
  { name: "describe", description: "Describe one authority-qualified catalogue address at the revision returned by search.", inputSchema: { type: "object", required: ["address", "catalogueRevision"], properties: { address: resourceAddressSchema, catalogueRevision: { type: "integer", minimum: 0 } }, additionalProperties: false } },
  { name: "invoke", description: "Invoke one authority-qualified operation at the revision returned by search. Use a stable clientRequestId to make retries identifiable.", inputSchema: { type: "object", required: ["address", "catalogueRevision"], properties: { clientRequestId: { type: "string", maxLength: 128 }, address: resourceAddressSchema, catalogueRevision: { type: "integer", minimum: 0 }, input: { type: "object" } }, additionalProperties: false } },
  { name: "resume", description: "Resume a call that paused for approval. Pass the invocationId and continuationId from the paused answer. Waits while the owner decides in Enclavis Connect, then returns the result. Only the owner can decide; this never re-runs work.", inputSchema: { type: "object", required: ["invocationId", "continuationId"], properties: { invocationId: { type: "string", minLength: 64, maxLength: 64 }, continuationId: { type: "string", minLength: 64, maxLength: 64 } }, additionalProperties: false } },
  { name: "result", description: "Read the durable result of a paused call without asking for a decision. Use resume to continue a paused call. This never approves, denies, or re-runs work.", inputSchema: { type: "object", required: ["invocationId", "continuationId"], properties: { invocationId: { type: "string", minLength: 64, maxLength: 64 }, continuationId: { type: "string", minLength: 64, maxLength: 64 } }, additionalProperties: false } },
  { name: "skills", description: "Read named guidance for Connect's catalogue, artifacts, and bounded composition tools. This is read-only guidance; it cannot grant access or change Toolkit policy.", inputSchema: { type: "object", properties: { name: { enum: ["catalogue", "artifacts", "composition"] } }, additionalProperties: false } },
  { name: "execute", description: "Run one bounded JavaScript program. Its only API is catalogue.search(input), catalogue.describe({ address, catalogueRevision }), and catalogue.invoke({ address, catalogueRevision, input }); use those exact names. catalogue.search(...) returns { items, authorityRevision, ... }; pass address: page.items[n].address and catalogueRevision: page.authorityRevision to describe/invoke. To read a connection's HTTP API directly, catalogue.credentials({ connectionId }) returns stand ins for its sealed sign in fields and catalogue.fetch({ connectionId, url, method, headers, body }) sends GET or HEAD to that connection's own hosts, where Connect swaps the stand in for the real key. catalogue.propose(input) saves a new tool exactly as propose_tool does, and catalogue.proposeSchedule(input) saves a schedule exactly as propose_schedule does. Its search, describe and invoke calls are durably replayable; credentials and fetch run again on a resume.", inputSchema: { type: "object", required: ["code"], properties: { clientRequestId: { type: "string", maxLength: 128 }, code: { type: "string", maxLength: 65536 } }, additionalProperties: false } },
  { name: "propose_tool", description: "Propose a new tool for yourself. It is saved and waits for the person, who reviews it in Enclavis Connect; nobody can call it until they make it live. connections gives each connection the tool needs a short alias: { alias: \"notes\", connection: <connectionId from search>, placement: { in: \"header\", name: \"authorization\" } }, where placement is where the key goes (header, query or body field; authorization header if left out). source is a program for the execute runtime that reads its arguments as input, may call only catalogue.credentials({ connection: \"notes\" }) and catalogue.fetch({ connection: \"notes\", url, method, headers, body }), and returns an object. It names a connection only by its alias; any other value is refused. Put the stand in from credentials where placement says, for example headers: { authorization: \"Bearer \" + fields[0].value }. hosts lists the addresses it calls, each one a host its connections already use. class read may send only GET or HEAD; class write asks the person before each call. Proposing an existing name makes a new version that waits while the live one keeps running. For work in several steps, wrap each in await catalogue.step(\"name\", async () => ...): a finished step is saved, so a run Connect stopped goes on after it and never sends a change twice.", inputSchema: { type: "object", required: ["name", "description", "inputSchema", "source", "hosts", "connections", "class"], properties: { name: { type: "string", pattern: "^[a-z][a-z0-9_]{0,62}$" }, description: { type: "string", maxLength: 200 }, inputSchema: { type: "object" }, source: { type: "string", maxLength: 32768 }, hosts: { type: "array", items: { type: "string" }, minItems: 1, maxItems: 16 }, connections: { type: "array", minItems: 1, maxItems: 8, items: { type: "object", required: ["alias", "connection"], properties: { alias: { type: "string", pattern: "^[a-z][a-z0-9_]{0,31}$" }, connection: { type: "string", description: "The connectionId from search." }, placement: { type: "object", required: ["in", "name"], properties: { in: { enum: ["header", "query", "body"] }, name: { type: "string" } } } }, additionalProperties: false } }, class: { enum: ["read", "write"] } }, additionalProperties: false } },
  { name: "propose_schedule", description: "Propose that one of your built tools runs on its own on a timetable, in this Mac's time zone, with a fixed input. It waits for the person, who turns it on in Enclavis Connect; it never runs before that. Each run uses your scope and the tool's live version. A write tool still asks the person before each run unless they chose Always allow. when is { kind: \"every\", minutes: 5 to 10080 }, { kind: \"daily\", at: \"HH:MM\" } or { kind: \"weekly\", days: [\"mon\", \"thu\"], at: \"HH:MM\" }, or { kind: \"cron\", cron: \"30 9 * * 1-5\", zone: \"Europe/London\" } with five fields and an IANA time zone (default: this Mac).", inputSchema: { type: "object", required: ["tool", "when"], properties: { tool: { type: "string", pattern: "^[a-z][a-z0-9_]{0,62}$" }, input: { type: "object" }, when: { type: "object" } }, additionalProperties: false } },
  { name: "artifact_create", description: "Create an immutable text, JSON or canonical-base64 binary artifact. Provide exactly one of content or contentBase64.", inputSchema: { type: "object", properties: { content: { type: "string" }, contentBase64: { type: "string" }, mediaType: { type: "string" }, label: { type: "string" } }, additionalProperties: false } },
  { name: "artifact_show", description: "Read an artifact through its authenticated localhost link.", inputSchema: { type: "object", required: ["artifactId"], properties: { artifactId: { type: "string" } }, additionalProperties: false } },
  { name: "artifact_update", description: "Create the next immutable version of an artifact. Provide exactly one of content or contentBase64.", inputSchema: { type: "object", required: ["artifactId"], properties: { artifactId: { type: "string" }, content: { type: "string" }, contentBase64: { type: "string" }, mediaType: { type: "string" }, label: { type: "string" } }, additionalProperties: false } },
  { name: "artifact_delete", description: "Tombstone an artifact so its link stops serving bytes.", inputSchema: { type: "object", required: ["artifactId"], properties: { artifactId: { type: "string" } }, additionalProperties: false } },
] as const;

const asAddress = (value: unknown): ResourceAddressV1 | undefined => {
  const address = asRecord(value);
  if (address === undefined || address.schema !== "ResourceAddressV1" || (address.authorityId !== "local" && address.authorityId !== "enclavis") || typeof address.connectionId !== "string" || typeof address.connectionGeneration !== "number" || !Number.isSafeInteger(address.connectionGeneration) || (address.resourceKind !== "model" && address.resourceKind !== "tool") || typeof address.operationKey !== "string") return undefined;
  // An address is a closed capability.  Keep only the fields that name it:
  // otherwise a client-added display field can change a durable ledger row
  // even though it cannot change what Connect will call.
  return {
    schema: "ResourceAddressV1",
    authorityId: address.authorityId,
    resourceKind: address.resourceKind,
    connectionId: address.connectionId,
    connectionGeneration: address.connectionGeneration,
    operationKey: address.operationKey,
  };
};

const asRevision = (value: unknown): number | undefined => Number.isSafeInteger(value) && (value as number) >= 0 ? value as number : undefined;
const content = (id: unknown, structuredContent: object, isError = false): McpAnswer =>
  result(id, { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent, isError });

/** An inline invocation result is canonical JSON, not necessarily an object. */
const parsedOutput = (value: string): unknown | undefined => {
  try { return JSON.parse(value) as unknown; } catch { return undefined; }
};
// Agent tool-call labels are often operation names, not globally unique ids.
// An explicit caller id is the durable logical identity across transport
// retries. Without one, the MCP envelope id and work scope this one call.
const requestId = (id: unknown, clientRequestId: string | undefined, work: unknown): string =>
  createHash("sha256").update(JSON.stringify(clientRequestId === undefined
    ? ["mcp-envelope", id, work]
    : ["explicit-client-request", clientRequestId])).digest("hex");

/* A harness that fills in every field it is shown sends "" for each one it meant to leave out. So an empty
   string in a field the tool does not require means the field is absent. Artifact content is the exception:
   empty content is a real, empty artifact, and artifactBytes decides which of the two bodies was meant. */
const withoutEmptyOptionals = (tool: string, arguments_: Record<string, unknown>): Record<string, unknown> => {
  const schema = catalogueTools.find((entry) => entry.name === tool)?.inputSchema;
  const required: readonly string[] = schema !== undefined && "required" in schema ? schema.required : [];
  return Object.fromEntries(Object.entries(arguments_).filter(([key, value]) => value !== "" || required.includes(key) || key === "content" || key === "contentBase64"));
};

/** Text is convenient for an agent; canonical base64 carries binary without another endpoint. */
const artifactBytes = (arguments_: Record<string, unknown>): Buffer | undefined => {
  if (typeof arguments_.content === "string" && (arguments_.contentBase64 === undefined || arguments_.contentBase64 === "")) return Buffer.from(arguments_.content, "utf8");
  if ((arguments_.content !== undefined && arguments_.content !== "") || typeof arguments_.contentBase64 !== "string" || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(arguments_.contentBase64)) return undefined;
  const bytes = Buffer.from(arguments_.contentBase64, "base64");
  return bytes.toString("base64") === arguments_.contentBase64 ? bytes : undefined;
};

/**
 * `budgetMs` is what is left of the pass the caller sent. Every call this
 * message starts finishes inside it, because authority to act ends when the
 * pass does, and a call still running upstream is still acting.
 */
export const answerMcpMessage = async (catalogue: Catalogue, _sourceNames: ReadonlyMap<string, string>, attachmentId: string, message: unknown, budgetMs?: number, artifactUri?: (artifactId: string) => string, artifacts?: ArtifactStore, onCompletedInvocation?: () => void, onInvocationOutcome?: (outcome: InvocationOutcomeV1) => void, elicit?: Elicit, waitForOwner: (outcome: InvocationOutcomeV1) => Promise<InvocationOutcomeV1> = async (outcome) => outcome): Promise<McpAnswer> => {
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
    return result(id, { tools: catalogueTools, nextCursor: undefined });
  }

  if (method === "tools/call") {
    const asked = typeof params.name === "string" ? params.name : undefined;
    const given = params.arguments === undefined ? {} : asRecord(params.arguments);
    if (asked === undefined) return error(id, -32602, "Name the Connect tool to call.");
    if (given === undefined) return error(id, -32602, "The arguments must be an object.");
    const arguments_ = withoutEmptyOptionals(asked, given);
    if (asked.startsWith("artifact_")) {
      const artifactId = typeof arguments_.artifactId === "string" ? arguments_.artifactId : undefined;
      const bytes = artifactBytes(arguments_);
      if (artifacts === undefined) return toolTrouble(id, "Artifact storage is unavailable.");
      if (asked === "artifact_create" && bytes !== undefined) {
        const output = artifacts.put(bytes, typeof arguments_.mediaType === "string" ? arguments_.mediaType : "text/plain", typeof arguments_.label === "string" ? arguments_.label : "Agent artifact", new Date().toISOString());
        return content(id, { output, ...(artifactUri === undefined ? {} : { uri: artifactUri(output.artifactId) }) });
      }
      if (asked === "artifact_show" && artifactId !== undefined) { const value = artifacts.readCurrent(artifactId); return value === undefined ? toolTrouble(id, "This artifact is unavailable.") : content(id, { artifactId: value.artifactId, sha256: value.sha256, mediaType: value.mediaType, size: value.bytes.byteLength, ...(artifactUri === undefined ? {} : { uri: artifactUri(value.artifactId) }) }); }
      if (asked === "artifact_update" && artifactId !== undefined && bytes !== undefined) { const output = artifacts.update(artifactId, bytes, typeof arguments_.mediaType === "string" ? arguments_.mediaType : "text/plain", typeof arguments_.label === "string" ? arguments_.label : "Agent artifact", new Date().toISOString()); return output === undefined ? toolTrouble(id, "This artifact is unavailable.") : content(id, { output, ...(artifactUri === undefined ? {} : { uri: artifactUri(output.artifactId) }) }); }
      if (asked === "artifact_delete" && artifactId !== undefined) return content(id, { artifactId, tombstoned: artifacts.remove(artifactId, new Date().toISOString()) });
      return error(id, -32602, "Artifact arguments are invalid.");
    }
    if (asked === "search") {
      const text = arguments_.text;
      const resourceKind = arguments_.resourceKind;
      const sourceLabel = typeof arguments_.sourceLabel === "string" ? arguments_.sourceLabel.trim() : arguments_.sourceLabel;
      const cursor = arguments_.cursor;
      if ((text !== undefined && typeof text !== "string") || (resourceKind !== undefined && resourceKind !== "model" && resourceKind !== "tool") || (sourceLabel !== undefined && typeof sourceLabel !== "string") || (cursor !== undefined && typeof cursor !== "string")) return error(id, -32602, "search arguments are invalid.");
      return content(id, await catalogue.search({ attachmentId, ...(typeof text === "string" ? { text } : {}), ...(resourceKind === "model" || resourceKind === "tool" ? { resourceKind } : {}), ...(sourceLabel ? { sourceLabel } : {}), ...(typeof cursor === "string" ? { cursor } : {}) }));
    }
    if (asked === "result" || asked === "resume") {
      const invocationId = arguments_.invocationId;
      const continuationId = arguments_.continuationId;
      if (typeof invocationId !== "string" || !/^[0-9a-f]{64}$/.test(invocationId) || typeof continuationId !== "string" || !/^[0-9a-f]{64}$/.test(continuationId)) return error(id, -32602, `${asked} arguments are invalid.`);
      const read = await catalogue.result(invocationId, continuationId, attachmentId);
      const outcome = asked === "resume" ? await waitForOwner(read) : read;
      return content(id, outcome, outcome.status !== "completed");
    }
    if (asked === "skills") {
      const name = arguments_.name;
      if (name !== undefined && name !== "catalogue" && name !== "artifacts" && name !== "composition") return error(id, -32602, "skills arguments are invalid.");
      const skills = [
        { name: "catalogue", guidance: "Use search to obtain the current authority-qualified address and revision, describe it when you need its input shape, then invoke it with that exact revision. A stale address must be searched again. When a call pauses for approval, call resume with its invocationId and continuationId." },
        { name: "artifacts", guidance: "Use artifact_create, artifact_show, artifact_update, and artifact_delete for durable local artifacts. Updates create immutable lineage versions; deletion tombstones the current version." },
        { name: "composition", guidance: "Use execute for bounded JavaScript that calls only catalogue.search, catalogue.describe, catalogue.invoke, catalogue.credentials, catalogue.fetch, catalogue.propose and catalogue.proposeSchedule. To keep a program as a tool, send it to propose_tool; the person decides if it goes live. To run a tool on a timetable, send it to propose_schedule. Child calls retain the attached Toolkit and durable parent/ordinal identity; an approval pauses before dispatch." },
      ];
      return content(id, { schema: "ConnectSkillsV1", skills: name === undefined ? skills : skills.filter((skill) => skill.name === name) });
    }
    if (asked === "propose_tool") {
      if (catalogue.propose === undefined) return toolTrouble(id, "This Connect cannot save built tools.");
      const proposal = await catalogue.propose(proposalFrom(attachmentId, arguments_));
      return content(id, proposal, proposal.status !== "saved");
    }
    if (asked === "propose_schedule") {
      if (catalogue.proposeSchedule === undefined) return toolTrouble(id, "This Connect cannot save schedules.");
      const proposal = await catalogue.proposeSchedule(attachmentId, arguments_);
      return content(id, proposal, proposal.status !== "saved");
    }
    if (asked === "execute") {
      const clientRequestId = arguments_.clientRequestId;
      const code = arguments_.code;
      if (typeof code !== "string" || (clientRequestId !== undefined && (typeof clientRequestId !== "string" || clientRequestId.length === 0 || clientRequestId.length > 128))) return error(id, -32602, "execute arguments are invalid.");
      const outcome = await waitForOwner(await catalogue.execute({ schema: "ConductorRunRequestV1", clientRequestId: requestId(id, typeof clientRequestId === "string" ? clientRequestId : undefined, { code }), attachmentId, code }, budgetMs));
      onInvocationOutcome?.(outcome);
      if (outcome.status !== "completed") return content(id, outcome, true);
      onCompletedInvocation?.();
      if (outcome.output.kind !== "inline_json") {
        if (artifactUri === undefined) return toolTrouble(id, "The program returned an artifact but this Connect endpoint cannot deliver it.");
        const output = outcome.output;
        return result(id, {
          content: [{ type: "resource_link", uri: artifactUri(output.artifactId), name: `Program result ${output.artifactId}`, mimeType: output.mediaType }],
          structuredContent: { schema: outcome.schema, status: outcome.status, invocationId: outcome.invocationId, output },
          isError: false,
        });
      }
      const output = parsedOutput(outcome.output.canonicalJson);
      if (output === undefined) return toolTrouble(id, "The program returned a result Connect cannot safely represent.");
      return content(id, { schema: outcome.schema, status: outcome.status, invocationId: outcome.invocationId, output });
    }
    const address = asAddress(arguments_.address);
    const catalogueRevision = asRevision(arguments_.catalogueRevision);
    if (address === undefined || catalogueRevision === undefined) return error(id, -32602, "Name an authority-qualified address and its catalogue revision.");
    if (asked === "describe") return content(id, await catalogue.describe(address, catalogueRevision, attachmentId));
    if (asked !== "invoke") return error(id, -32602, `No Connect tool is named ${asked}.`);
    const toolInput = arguments_.input === undefined ? {} : asRecord(arguments_.input);
    const clientRequestId = arguments_.clientRequestId;
    if (toolInput === undefined || (clientRequestId !== undefined && (typeof clientRequestId !== "string" || clientRequestId.length === 0 || clientRequestId.length > 128))) return error(id, -32602, "invoke arguments are invalid.");
    const input = elicit === undefined ? toolInput : await completeInputByElicitation(elicit, await catalogue.describe(address, catalogueRevision, attachmentId), toolInput);
    if (input === undefined) return toolTrouble(id, "The missing input was not given, so nothing ran.");
    const outcome = await waitForOwner(await catalogue.invoke({ schema: "InvocationRequestV1", clientRequestId: requestId(id, typeof clientRequestId === "string" ? clientRequestId : undefined, { address, catalogueRevision, input }), attachmentId, address, catalogueRevision, input }, budgetMs));
    onInvocationOutcome?.(outcome);
    if (outcome.status !== "completed") return content(id, outcome, true);
    onCompletedInvocation?.();
    if (outcome.output.kind !== "inline_json") {
      if (artifactUri === undefined) return toolTrouble(id, "The operation returned an artifact but this Connect endpoint cannot deliver it.");
      const output = outcome.output;
      return result(id, {
        content: [{ type: "resource_link", uri: artifactUri(output.artifactId), name: `Tool result ${output.artifactId}`, mimeType: output.mediaType }],
        structuredContent: { schema: outcome.schema, status: outcome.status, invocationId: outcome.invocationId, output },
        isError: false,
      });
    }
    const output = parsedOutput(outcome.output.canonicalJson);
    if (output === undefined) return toolTrouble(id, "The operation returned a result Connect cannot safely represent.");
    return content(id, { schema: outcome.schema, status: outcome.status, invocationId: outcome.invocationId, output });
  }

  return error(id, -32601, `Connect does not answer ${method}.`);
};
