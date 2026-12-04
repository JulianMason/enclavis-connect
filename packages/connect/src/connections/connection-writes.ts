import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { ModelWireProfile, OAuthSubscriptionProfile, ToolProtocolV1 } from "../contracts/types.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js"; import { forgetModelSwitches } from "../internal/persistence/model-switch-store.js";
import {
  clearModelConnectionCredential,
  deleteModelConnectionByPlan,
  disconnectModelConnection,
  insertStagedModelConnection,
  listModelConnections,
  replaceCatalogueModels,
  settleStagedModelConnection,
  type ModelConnectionRow,
} from "../internal/persistence/model-connection-store.js";
import {
  clearToolConnectionCredential,
  deleteToolConnectionByPlan,
  disconnectToolConnection,
  insertStagedToolConnection,
  listToolConnections,
  replaceCatalogueTools,
  settleStagedToolConnection,
  type ToolConnectionRow,
} from "../internal/persistence/tool-connection-store.js";
import type { UpstreamProbe } from "../internal/upstream/model-probe.js";
import type { ToolSourceDiscovery } from "../internal/upstream/mcp-client.js";
import { stopStdioSource } from "../internal/upstream/stdio-source.js";
import type { ProtocolRegistry } from "../internal/protocols/registry.js";
import { isMcpAppDocument, storeMcpAppBundle } from "../internal/artifacts/mcp-app.js";
import type { ArtifactStore } from "../internal/artifacts/local-owner.js";
import type { ExecutableIntegrationPackageBindingV1 } from "../internal/executable-integrations/registration.js";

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
  /**
   * One number for everything the owner has connected, from the shared
   * allocator.
   *
   * It counts the rows a disconnect left behind as well as the live ones, so it
   * never goes backwards. A consumer that saw a number can trust that a later
   * change carries a larger one, and a number that was once live is never handed
   * out again.
   */
  readonly revision: number;
}

export const readAuthorityState = (database: DatabaseSync): AuthorityState => ({
  models: listModelConnections(database),
  toolSources: listToolConnections(database),
  revision: currentAuthorityRevision(database),
});

export const authorityRevision = (state: AuthorityState): number => state.revision;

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
      row.generation, row.revision, row.lifecycleState, row.credentialKind, row.credentialLocator ?? null, row.modelKey ?? null, row.subscriptionProfile, row.wireProfile,
      ...(row.outboundProxy === undefined ? [] : [row.outboundProxy]),
    ]),
    state.toolSources.map((row) => [
      row.connectionId, row.protocol, row.source, row.label, row.enabled,
      row.generation, row.revision, row.lifecycleState, row.credentialKind, row.credentialLocator ?? null, row.accountLabel ?? null,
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
  | { readonly kind: "add_model"; readonly provider: string; readonly endpoint: string; readonly label: string; readonly modelKey?: string; readonly wireProfile?: ModelWireProfile }
  | { readonly kind: "add_tool_source"; readonly protocol: Exclude<ToolProtocolV1, "executable">; readonly source: string; readonly label: string }
  | { readonly kind: "add_tool_source"; readonly protocol: "executable"; readonly source: string; readonly label: string; readonly packageBinding: ExecutableIntegrationPackageBindingV1 };

export interface ConnectionWrite {
  /** Names the credential that is about to exist. Everything after this is recoverable. */
  stage(at: string): void;
  /** Asks the upstream, with the material as it was stored. */
  verify(secret: string | undefined, accountId?: string): Promise<boolean | "credential_rejected" | { readonly refusal: string }>;
  settle(at: string): void;
  /** Removes the unfinished write. */
  discard(): void;
  /** The state as it stands once this write is durable, without reading it back. */
  appliedState(before: AuthorityState): AuthorityState;
}

export interface ConnectionWriteOptions {
  readonly database: DatabaseSync;
  readonly models: UpstreamProbe;
  readonly protocols: ProtocolRegistry;
  readonly planId: string;
  readonly planDigest: string;
  readonly connectionId: string;
  readonly generation: number;
  readonly revision: number;
  readonly credentialKind: "api_key" | "none";
  readonly credentialLocator: string | undefined;
  /** Safe marker for the owner of a non-key credential at this opaque locator. */
  readonly accountLabel?: string;
  readonly subscriptionProfile?: OAuthSubscriptionProfile;
  readonly wireProfile?: ModelWireProfile;
  /** The connection's own proxy, so a changed address is asked the way its calls will go. */
  readonly outboundProxy?: string;
  /** The one immutable owner for source-provided MCP App resources. */
  readonly artifacts?: ArtifactStore;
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
    accountLabel: options.accountLabel,
    modelKey: draft.modelKey,
    subscriptionProfile: options.subscriptionProfile ?? "generic_oauth",
    wireProfile: options.wireProfile ?? draft.wireProfile ?? "openai_compatible",
    planId: options.planId,
    planDigest: options.planDigest,
    revision: options.revision,
  };
  let served: readonly string[] | undefined;
  return {
    stage: (at) => insertStagedModelConnection(options.database, row, at),
    verify: async (secret, accountId) => {
      const listed = await options.models.listModels(draft.endpoint, secret, { credentialKind: options.credentialKind, accountId, subscriptionProfile: row.subscriptionProfile, wireProfile: row.wireProfile, ...(options.outboundProxy === undefined ? {} : { proxy: options.outboundProxy }) });
      if (listed === undefined) return false;
      if (listed === "credential_rejected") return listed;
      // An endpoint that serves nothing is not a connection the owner can use,
      // and Connect would tell them their agents can use it.
      if (listed.length === 0) return false;
      if (draft.modelKey !== undefined && !listed.includes(draft.modelKey)) return false;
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
    appliedState: (before) => ({ ...before, models: [...before.models, { ...row, lifecycleState: "connected" }], revision: options.revision }),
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
    accountLabel: options.accountLabel,
    planId: options.planId,
    planDigest: options.planDigest,
    ...(draft.protocol === "executable" ? draft.packageBinding : {}),
  };
  let discovered: ToolSourceDiscovery | undefined;
  return {
    stage: (at) => insertStagedToolConnection(options.database, row, at),
    verify: async (secret) => {
      const answer = await options.protocols.discover(draft.protocol, draft.source, secret);
      if (answer === undefined) return false;
      // A source that offers nothing is not a connection the owner can use.
      if (answer.tools.length === 0) return answer.refusal === undefined ? false : { refusal: answer.refusal };
      if (echoesCredential(JSON.stringify(answer.tools), secret)
        || answer.tools.some((tool) => tool.appResource !== undefined && (
          options.artifacts === undefined
          || !isMcpAppDocument(tool.appResource.bytes, tool.appResource.mediaType)
          || secret !== undefined && secret.length >= 8 && tool.appResource.bytes.includes(Buffer.from(secret, "utf8"))
        ))) return false;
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
          deliveryRecipe: tool.deliveryRecipe,
          appArtifactId: tool.appResource === undefined
            ? undefined
            : storeMcpAppBundle(options.artifacts!, tool.appResource.bytes, tool.appResource.mediaType, `${draft.label}: ${tool.label}`, at),
        })),
        at,
      );
      settleStagedToolConnection(options.database, options.connectionId, at);
    },
    discard: () => deleteToolConnectionByPlan(options.database, options.planId),
    appliedState: (before) => ({ ...before, toolSources: [...before.toolSources, { ...row, lifecycleState: "connected" }], revision: options.revision }),
  };
};

export const connectionWrite = (draft: ConnectionDraft, options: ConnectionWriteOptions): ConnectionWrite =>
  draft.kind === "add_model" ? modelWrite(draft, options) : toolWrite(draft, options);

/**
 * The connection a disconnect ends, and which table holds it.
 *
 * The row is carried rather than looked up again, because the plan was bound to
 * the state this row was read from. A row that changed since then fails the
 * digest check before any of this runs.
 */
export type DisconnectDraft =
  | { readonly kind: "model"; readonly row: ModelConnectionRow }
  | { readonly kind: "tool_source"; readonly row: ToolConnectionRow };

export interface DisconnectWrite {
  /**
   * The one step a disconnect cannot be interrupted inside.
   *
   * The connection stops being eligible and everything it offered goes, as one
   * database write. Either the owner's agents can still use it and its catalogue
   * is whole, or it serves nothing and offers nothing. There is no state in
   * between for a crash to leave behind.
   */
  end(at: string): void;
  /**
   * Records that the credential this row named is gone.
   *
   * Until this lands, the row still names material that may exist, which is what
   * lets recovery find an unfinished purge and finish it.
   */
  purged(at: string): void;
  /** The state as it stands once the disconnect is durable, without reading it back. */
  appliedState(before: AuthorityState): AuthorityState;
}

export interface DisconnectWriteOptions {
  readonly database: DatabaseSync;
  readonly planId: string;
  readonly planDigest: string;
  readonly revision: number;
}

/** Runs the two statements of `end` as one, so a crash cannot land between them. */
const atomically = (database: DatabaseSync, work: () => void): void => {
  database.exec("BEGIN IMMEDIATE");
  try {
    work();
    database.exec("COMMIT");
  } catch (error) {
    database.exec("ROLLBACK");
    throw error;
  }
};

export const disconnectWrite = (draft: DisconnectDraft, options: DisconnectWriteOptions): DisconnectWrite => {
  const ended = { connectionId: draft.row.connectionId, revision: options.revision, planId: options.planId, planDigest: options.planDigest };
  return draft.kind === "model"
    ? {
        end: (at) => atomically(options.database, () => {
          replaceCatalogueModels(options.database, draft.row.connectionId, [], at); forgetModelSwitches(options.database, draft.row.connectionId);
          disconnectModelConnection(options.database, ended, at);
        }),
        purged: (at) => clearModelConnectionCredential(options.database, draft.row.connectionId, at),
        appliedState: (before) => ({ ...before, models: before.models.filter((row) => row.connectionId !== draft.row.connectionId), revision: options.revision }),
      }
    : {
        end: (at) => {
          atomically(options.database, () => {
            replaceCatalogueTools(options.database, draft.row.connectionId, [], at);
            disconnectToolConnection(options.database, ended, at);
          });
          stopStdioSource(draft.row.source);
        },
        purged: (at) => clearToolConnectionCredential(options.database, draft.row.connectionId, at),
        appliedState: (before) => ({ ...before, toolSources: before.toolSources.filter((row) => row.connectionId !== draft.row.connectionId), revision: options.revision }),
      };
};
