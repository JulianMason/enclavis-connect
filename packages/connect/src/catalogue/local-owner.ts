import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { C0BoundaryError } from "../contracts/errors.js";
import type { Catalogue } from "./index.js";
import type {
  InvocationFailedV1,
  InvocationRequestV1,
  InvocationOutcomeV1,
  ResourceAddressV1,
  ResourceDescriptionV1,
  ResourceSummaryV1,
  ResumeRequestV1,
  SearchQueryV1,
  SearchPageV1,
} from "../contracts/types.js";
import { catalogueModelSummary, listCatalogueModels } from "../internal/persistence/model-connection-store.js";
import { catalogueToolSummary, listCatalogueTools, listToolConnections } from "../internal/persistence/tool-connection-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";
import { credentialLocator, type CredentialStore } from "../internal/credentials/os-credential-store.js";
import type { ToolCallChannel } from "../internal/upstream/mcp-client.js";
import { canonicalJson } from "../internal/canonical-json.js";

/**
 * What the owner's connected upstreams offer, read from the database.
 *
 * Reading is answered from the database alone. The catalogue is what each
 * source said when it was connected, so a source that is slow or offline does
 * not slow down a page the owner is reading. Calling a tool is the one thing
 * here that reaches out, and it re-reads the catalogue first.
 */
export interface LocalCatalogueOptions {
  readonly database: DatabaseSync;
  readonly credentials: CredentialStore;
  readonly tools: ToolCallChannel;
}

/** The largest answer this build can hand back whole, as canonical JSON. */
const maximumInlineBytes = 256 * 1024;
const maximumRequestIdLength = 128;

const digest = (value: string): string => createHash("sha256").update(value).digest("hex");

/** The one text that names a resource, used wherever an address must be compared or hashed. */
const addressText = (address: ResourceAddressV1): string =>
  [address.authorityId, address.resourceKind, address.connectionId, String(address.connectionGeneration), address.operationKey].join(" ");

/**
 * The name of one call, derived from what the call is rather than from a clock.
 *
 * The same request asked twice is the same invocation, so the same name comes
 * back. This build holds no invocation table yet, so the name is an identity
 * and not yet a record: a repeat still reaches the source. The durable spine
 * that makes a repeat return the first answer arrives with that table.
 */
const invocationName = (request: InvocationRequestV1, inputDigest: string): string =>
  digest([request.attachmentId, request.clientRequestId, addressText(request.address), String(request.catalogueRevision), inputDigest].join(" "));

const failed = (invocationId: string, reason: InvocationFailedV1["reason"], message: string): InvocationFailedV1 =>
  ({ schema: "InvocationResultV1", status: "failed", invocationId, reason, message });

const matches = (item: ResourceSummaryV1, text: string): boolean =>
  item.label.toLowerCase().includes(text)
  || item.description.toLowerCase().includes(text)
  || item.address.operationKey.toLowerCase().includes(text);

const parsedSchema = (value: string): Readonly<Record<string, unknown>> => {
  try {
    const parsed: unknown = JSON.parse(value);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

export const createLocalCatalogue = ({ database, credentials, tools }: LocalCatalogueOptions): Catalogue => {
  const allItems = (kind: SearchQueryV1["resourceKind"]): readonly ResourceSummaryV1[] => [
    ...(kind === "tool" ? [] : listCatalogueModels(database).map(catalogueModelSummary)),
    ...(kind === "model" ? [] : listCatalogueTools(database).map(catalogueToolSummary)),
  ];

  return {
    search: async (query: SearchQueryV1): Promise<SearchPageV1> => {
      const empty: SearchPageV1 = { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, authorityRevision: 0 };
      // Every page this owner returns is the whole answer, so it never issues a
      // cursor. A cursor that arrives here was not issued by Connect, and there
      // is nothing after the one page it could mean.
      if (query.cursor !== undefined) return empty;
      const text = query.text?.trim().toLowerCase() ?? "";
      const items = allItems(query.resourceKind).filter((item) => text.length === 0 || matches(item, text));
      if (items.length === 0) return empty;
      return { schema: "SearchPageV1", status: "ready", items, nextCursor: null, authorityRevision: currentAuthorityRevision(database) };
    },

    describe: async (address: ResourceAddressV1, revision: number): Promise<ResourceDescriptionV1> => {
      // A description is only usable with the catalogue it came from. Answering
      // an older revision would describe a tool the owner may have disconnected.
      if (revision !== currentAuthorityRevision(database)) return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "stale_revision" };
      // An address from another authority is not this catalogue's to answer,
      // whatever identifiers it carries.
      if (address.authorityId !== "local") return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "unknown_address" };
      const found = allItems(address.resourceKind).find((item) =>
        item.address.connectionId === address.connectionId
        && item.address.connectionGeneration === address.connectionGeneration
        && item.address.operationKey === address.operationKey);
      if (found === undefined) return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "unknown_address" };
      const schema = address.resourceKind === "tool"
        ? listCatalogueTools(database).find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey)?.inputSchema
        : undefined;
      return {
        schema: "ResourceDescriptionV1",
        status: "available",
        address: found.address,
        label: found.label,
        description: found.description,
        // A model takes the shape of the chat protocol, not one it declares.
        inputSchema: schema === undefined ? {} : parsedSchema(schema),
        outputSchema: {},
      };
    },

    /**
     * Calls one connected tool and returns what it said.
     *
     * The address and the revision are resolved again here, immediately before
     * the call, because the owner may have disconnected the source since the
     * agent read the catalogue. A stale address fails before anything runs.
     *
     * The credential belongs to the owner and reaches the source only. It is
     * never in the request the agent sent, and never in what is returned.
     */
    invoke: async (request: InvocationRequestV1, budgetMs?: number): Promise<InvocationOutcomeV1> => {
      const input = request.input ?? {};
      const canonicalInput = canonicalJson(input);
      const inputDigest = canonicalInput === undefined ? "" : digest(canonicalInput);
      const invocationId = invocationName(request, inputDigest);
      if (request.schema !== "InvocationRequestV1" || typeof request.clientRequestId !== "string" || request.clientRequestId.length === 0 || request.clientRequestId.length > maximumRequestIdLength || typeof request.attachmentId !== "string" || request.attachmentId.length === 0) {
        return failed(invocationId, "invalid_request", "the call did not name who is asking");
      }
      if (canonicalInput === undefined) return failed(invocationId, "invalid_request", "the call carried input this product cannot write as JSON");
      const address = request.address;
      if (address?.schema !== "ResourceAddressV1" || typeof address.connectionId !== "string" || !Number.isSafeInteger(address.connectionGeneration)) return failed(invocationId, "invalid_request", "the call did not carry a resource address");
      if (address.authorityId !== "local") return failed(invocationId, "invalid_request", "this owner answers for local resources only");
      // A model is used through the model endpoint, where the agent speaks the
      // chat protocol directly. Routing one through here would be a second way
      // to reach the same upstream, with its own rules to keep in step.
      if (address.resourceKind !== "tool") return failed(invocationId, "invalid_request", "a model is used through the model endpoint, not through a tool call");
      if (request.catalogueRevision !== currentAuthorityRevision(database)) return failed(invocationId, "stale_address", "the catalogue has changed since this address was read");
      // The source is resolved before the tool, because a source that is off
      // publishes no tools at all, and "no such tool" would be the wrong answer
      // to give an owner who simply switched it off.
      const connection = listToolConnections(database).find((row) => row.connectionId === address.connectionId && row.generation === address.connectionGeneration);
      if (connection === undefined || connection.lifecycleState !== "connected") return failed(invocationId, "stale_address", "this tool source is not connected");
      if (!connection.enabled) return failed(invocationId, "permission_denied", "the owner has turned this tool source off");
      const offered = listCatalogueTools(database).find((row) => row.connectionId === address.connectionId && row.connectionGeneration === address.connectionGeneration && row.operationKey === address.operationKey);
      if (offered === undefined) return failed(invocationId, "stale_address", "this tool is not in the current catalogue");
      const wantsKey = connection.credentialKind === "api_key";
      const secret = wantsKey && connection.credentialLocator !== undefined
        ? await credentials.read(credentialLocator(connection.connectionId, "api_key", connection.generation))
        : undefined;
      // A source the owner connected with a key is not called without it. An
      // unauthenticated call to the same address can be answered by a public or
      // default identity, and this product would report that as the owner's own
      // tool having run.
      if (wantsKey && secret === undefined) return failed(invocationId, "dispatch_failed", "the key this tool source needs could not be read, so Connect did not call it");
      // Reading the key went to the credential store and came back. The owner
      // may have turned the source off while it did, and a call sent after that
      // is a call they did not allow.
      if (request.catalogueRevision !== currentAuthorityRevision(database)) return failed(invocationId, "stale_address", "the catalogue changed while this call was being prepared");
      const still = listToolConnections(database).find((row) => row.connectionId === address.connectionId && row.generation === address.connectionGeneration);
      if (still === undefined || still.lifecycleState !== "connected") return failed(invocationId, "stale_address", "this tool source is not connected");
      if (!still.enabled) return failed(invocationId, "permission_denied", "the owner has turned this tool source off");
      const answer = await tools.callTool(connection.source, secret, address.operationKey, input, budgetMs);
      if (answer.outcome === "unreachable") return failed(invocationId, "dispatch_failed", answer.message);
      if (answer.outcome === "refused") return failed(invocationId, "dispatch_failed", answer.message);
      if (answer.outcome === "uncertain") {
        // The request went out and the answer was lost. Saying it failed would
        // invite a second call, and the first one may have already changed
        // something at the source.
        return { schema: "InvocationResultV1", status: "effect_unknown", invocationId, reconciliationId: digest(`reconcile ${invocationId}`), reason: answer.message.includes("in time") ? "provider_timeout" : "connection_lost" };
      }
      const canonical = canonicalJson(answer.result);
      if (canonical === undefined) return failed(invocationId, "dispatch_failed", "the tool answered with something this product cannot write as JSON; the call did run");
      const size = Buffer.byteLength(canonical);
      // Cutting the answer down would return something the tool never said.
      if (size > maximumInlineBytes) return failed(invocationId, "dispatch_failed", "the tool answered with more than this build can return whole; the call did run");
      return {
        schema: "InvocationResultV1",
        status: "completed",
        invocationId,
        output: { kind: "inline_json", canonicalJson: canonical, sha256: digest(canonical), mediaType: "application/json", size },
      };
    },
    resume: async (_request: ResumeRequestV1): Promise<InvocationOutcomeV1> => {
      throw new C0BoundaryError("Catalogue.resume");
    },
  };
};
