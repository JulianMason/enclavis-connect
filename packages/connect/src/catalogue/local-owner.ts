import type { DatabaseSync } from "node:sqlite";
import { C0BoundaryError } from "../contracts/errors.js";
import type { Catalogue } from "./index.js";
import type {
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
import { catalogueToolSummary, listCatalogueTools } from "../internal/persistence/tool-connection-store.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";

/**
 * What the owner's connected upstreams offer, read from the database.
 *
 * Nothing here calls an upstream. The catalogue is what each source said when
 * it was connected, so a source that is slow or offline does not slow down a
 * page the owner is reading. Invocation is a later artifact and still says so.
 */
export interface LocalCatalogueOptions {
  readonly database: DatabaseSync;
}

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

export const createLocalCatalogue = ({ database }: LocalCatalogueOptions): Catalogue => {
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

    invoke: async (_request: InvocationRequestV1): Promise<InvocationOutcomeV1> => {
      throw new C0BoundaryError("Catalogue.invoke");
    },
    resume: async (_request: ResumeRequestV1): Promise<InvocationOutcomeV1> => {
      throw new C0BoundaryError("Catalogue.resume");
    },
  };
};
