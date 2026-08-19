import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ToolProtocolV1 } from "../contracts/types.js";
import {
  deleteModelConnectionByPlan,
  insertStagedModelConnection,
  listModelConnections,
  replaceCatalogueModels,
  settleStagedModelConnection,
  type ModelConnectionRow,
} from "../internal/persistence/model-connection-store.js";
import {
  deleteToolConnectionByPlan,
  insertStagedToolConnection,
  listToolConnections,
  replaceCatalogueTools,
  settleStagedToolConnection,
  type ToolConnectionRow,
} from "../internal/persistence/tool-connection-store.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import type { ToolSourceDiscovery, ToolSourceProbe } from "../internal/upstream/mcp-client.js";

/**
 * The two-store write, once, for each kind of connection.
 *
 * A model upstream and a tool source are saved the same way: the row is staged,
 * the credential is stored and read back, the upstream is asked, and only then
 * is the row settled. The parts that differ are which table is written and what
 * counts as an answer, so only those parts live here. The owner keeps the order.
 */
export interface AuthorityState {
  readonly models: readonly ModelConnectionRow[];
  readonly toolSources: readonly ToolConnectionRow[];
}

export const readAuthorityState = (database: DatabaseSync): AuthorityState => ({
  models: listModelConnections(database),
  toolSources: listToolConnections(database),
});

/** One number for everything the owner has connected, from the shared allocator. */
export const authorityRevision = (state: AuthorityState): number =>
  [...state.models, ...state.toolSources].reduce((highest, row) => Math.max(highest, row.revision), 0);

/**
 * The digest a plan is bound to.
 *
 * Everything that decides where a credential is sent and which stored item is
 * used is in here, not only what the owner can see. A change to any of it
 * invalidates every open plan, whichever kind of connection changed.
 */
export const authorityDigest = (state: AuthorityState): string =>
  createHash("sha256").update(JSON.stringify([
    state.models.map((row) => [
      row.connectionId, row.provider, row.endpoint, row.label, row.enabled,
      row.generation, row.revision, row.lifecycleState, row.credentialKind, row.credentialLocator ?? null,
    ]),
    state.toolSources.map((row) => [
      row.connectionId, row.protocol, row.source, row.label, row.enabled,
      row.generation, row.revision, row.lifecycleState, row.credentialKind, row.credentialLocator ?? null,
    ]),
  ])).digest("hex");

/** What the catalogue columns accept. Display text is cut to fit; nothing else is. */
const maximumLabelLength = 128;
const maximumDescriptionLength = 2048;

/**
 * True when the answer carries the owner's own credential back.
 *
 * An upstream receives the key and then chooses every name, title, description
 * and schema that would be written down. A hostile one can name a tool after
 * the key it was just given, and the key would land in the database, in the
 * catalogue and on the owner's screen. So the answer is read for the key before
 * any of it is stored, and the whole connection is refused if it is there. The
 * matched material is never named in the refusal.
 */
const echoesCredential = (persisted: string, secret: string | undefined): boolean =>
  secret !== undefined && secret.length >= 8 && persisted.includes(secret);

export type ConnectionDraft =
  | { readonly kind: "add_model"; readonly provider: string; readonly endpoint: string; readonly label: string }
  | { readonly kind: "add_tool_source"; readonly protocol: ToolProtocolV1; readonly source: string; readonly label: string };

export interface ConnectionWrite {
  /** Names the credential that is about to exist. Everything after this is recoverable. */
  stage(at: string): void;
  /** Asks the upstream, with the material as it was stored. */
  verify(secret: string | undefined): Promise<boolean>;
  settle(at: string): void;
  /** Removes the unfinished write. */
  discard(): void;
  /** The state as it stands once this write is durable, without reading it back. */
  appliedState(before: AuthorityState): AuthorityState;
}

export interface ConnectionWriteOptions {
  readonly database: DatabaseSync;
  readonly models: UpstreamProbe;
  readonly tools: ToolSourceProbe;
  readonly planId: string;
  readonly planDigest: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly revision: number;
  readonly credentialKind: "api_key" | "none";
  readonly credentialLocator: string | undefined;
}

const modelWrite = (draft: Extract<ConnectionDraft, { kind: "add_model" }>, options: ConnectionWriteOptions): ConnectionWrite => {
  const row: ModelConnectionRow = {
    connectionId: options.connectionId,
    provider: draft.provider,
    endpoint: draft.endpoint,
    label: draft.label,
    enabled: true,
    generation: options.generation,
    lifecycleState: "staging",
    credentialKind: options.credentialKind,
    credentialLocator: options.credentialLocator,
    accountLabel: undefined,
    planId: options.planId,
    planDigest: options.planDigest,
    revision: options.revision,
  };
  let served: readonly string[] | undefined;
  return {
    stage: (at) => insertStagedModelConnection(options.database, row, at),
    verify: async (secret) => {
      const listed = await options.models.listModels(draft.endpoint, secret);
      if (listed === undefined) return false;
      // An endpoint that serves nothing is not a connection the owner can use,
      // and Connect would tell them their agents can use it.
      if (listed.length === 0) return false;
      if (echoesCredential(JSON.stringify(listed), secret)) return false;
      served = listed;
      return true;
    },
    settle: (at) => {
      // A settled connection always has its catalogue, so what the upstream
      // said is written first. The rows hang off the staging row until it
      // settles.
      if (served === undefined) throw new Error("connectd cannot settle a model connection it has not read");
      replaceCatalogueModels(
        options.database,
        options.connectionId,
        served.map((id) => ({
          connectionId: options.connectionId,
          connectionGeneration: options.generation,
          operationKey: id,
          label: id.slice(0, maximumLabelLength),
          description: `served by ${draft.label}`.slice(0, maximumDescriptionLength),
        })),
        at,
      );
      settleStagedModelConnection(options.database, options.connectionId, at);
    },
    discard: () => deleteModelConnectionByPlan(options.database, options.planId),
    // The new row is the newest write, so it belongs at the end of the list the
    // database itself reads back in creation order.
    appliedState: (before) => ({ ...before, models: [...before.models, { ...row, lifecycleState: "connected" }] }),
  };
};

const toolWrite = (draft: Extract<ConnectionDraft, { kind: "add_tool_source" }>, options: ConnectionWriteOptions): ConnectionWrite => {
  const row: ToolConnectionRow = {
    connectionId: options.connectionId,
    protocol: draft.protocol,
    source: draft.source,
    label: draft.label,
    enabled: true,
    generation: options.generation,
    revision: options.revision,
    lifecycleState: "staging",
    credentialKind: options.credentialKind,
    credentialLocator: options.credentialLocator,
    accountLabel: undefined,
    planId: options.planId,
    planDigest: options.planDigest,
  };
  let discovered: ToolSourceDiscovery | undefined;
  return {
    stage: (at) => insertStagedToolConnection(options.database, row, at),
    verify: async (secret) => {
      const answer = await options.tools.discoverTools(draft.source, secret);
      if (answer === undefined) return false;
      // A source that offers nothing is not a connection the owner can use.
      if (answer.tools.length === 0) return false;
      if (echoesCredential(JSON.stringify(answer.tools), secret)) return false;
      discovered = answer;
      return true;
    },
    settle: (at) => {
      // A settled source always has its catalogue, so what the source said is
      // written first. The rows hang off the staging row until it settles.
      if (discovered === undefined) throw new Error("connectd cannot settle a tool source it has not read");
      replaceCatalogueTools(
        options.database,
        options.connectionId,
        discovered.tools.map((tool) => ({
          connectionId: options.connectionId,
          connectionGeneration: options.generation,
          operationKey: tool.operationKey,
          label: tool.label,
          description: tool.description,
          inputSchema: tool.inputSchema,
        })),
        at,
      );
      settleStagedToolConnection(options.database, options.connectionId, at);
    },
    discard: () => deleteToolConnectionByPlan(options.database, options.planId),
    appliedState: (before) => ({ ...before, toolSources: [...before.toolSources, { ...row, lifecycleState: "connected" }] }),
  };
};

export const connectionWrite = (draft: ConnectionDraft, options: ConnectionWriteOptions): ConnectionWrite =>
  draft.kind === "add_model" ? modelWrite(draft, options) : toolWrite(draft, options);
