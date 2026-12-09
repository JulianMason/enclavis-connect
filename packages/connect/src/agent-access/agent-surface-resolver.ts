import type { DatabaseSync } from "node:sqlite";
import type { Catalogue } from "../catalogue/index.js";
import { connectTokenEnvName, type ConnectSurfaceV1 } from "../internal/agents/agent-adapter.js";
import { listHostedModels } from "../internal/agents/model-endpoint-hosted.js";
import { listCatalogueModels, listModelConnections } from "../internal/persistence/model-connection-store.js";
import { readDefaultModelRoute } from "../internal/persistence/model-route-store.js";
import { findCanaryTool, listCatalogueTools } from "../internal/persistence/tool-connection-store.js";
import { classifyCanaryTool } from "./canary-tool.js";
import { currentAuthorityRevision } from "../internal/persistence/authority-revision.js";

interface AgentSurfaceResolverOptions {
  readonly database: DatabaseSync;
  readonly modelOrigin: () => string;
  readonly catalogue?: Catalogue;
}

export const createAgentSurfaceResolver = ({ database, modelOrigin, catalogue }: AgentSurfaceResolverOptions) => {
/**
 * The address and names an agent is given.
 *
 * Nothing here is a secret. The pass an agent needs is read from its own
* environment when it runs, so a configuration file Connect writes grants
* nothing to anyone who copies it.
*/
return async (withTools: boolean, requiresModel = true): Promise<ConnectSurfaceV1 | "model_selection_required" | "model_not_configured" | "tools_not_configured" | "tools_not_eligible" | undefined> => {
  const models = listCatalogueModels(database);
  // With no model on this computer, a ready Enclavis account's models stand in: the one the Account marks as its default,
  // else the first by id in byte order. Two marked take the first of them by id in byte order.
  const hostedItems = models.length === 0 && requiresModel ? (await listHostedModels(catalogue)).items : [];
  const hostedId = (item: (typeof hostedItems)[number]): string => `enclavis/${item.address.operationKey}`;
  const hosted = hostedItems.map(hostedId).sort();
  const hostedPick = hostedItems.filter((item) => item.default === true).map(hostedId).sort()[0] ?? hosted[0];
  // An agent that needs a model cannot be attached before the owner adds one,
  // whatever else is missing, so that is the one thing it is told.
  if (models.length === 0 && requiresModel && hosted.length === 0) return "model_not_configured";
  const connections = new Map(listModelConnections(database).map((connection) => [connection.connectionId, connection]));
  const route = readDefaultModelRoute(database);
  const routed = route === undefined ? undefined : models.find((candidate) => candidate.connectionId === route.connectionId && candidate.connectionGeneration === route.connectionGeneration && candidate.operationKey === route.modelKey);
  // A connection label can intentionally name one advertised model. Honour
  // that choice before the catalogue fallback: providers need not publish
  // their usable models first.  A connection whose label names an advertised
  // model is that explicit choice.  A one-model connection needs no further
  // question.  More than one otherwise has no safe default: choosing an
  // arbitrary row can send an agent to a model that the owner's credential
  // cannot use and make a good connection look broken. The owner now switches
  // off each model their credential cannot use, so the list holds only models
  // they keep on. With nothing chosen, the one taken is the first model still
  // on at the connection added first (then by connection id), by model id in
  // byte order: the same answer every time, read from lists already in hand.
  const selected = models.filter((candidate) => connections.get(candidate.connectionId)?.modelKey === candidate.operationKey);
  // Keep the original explicit label convention for connections created
  // before model selection existed. New multi-model sources must use the
  // persisted modelKey above; they are never auto-picked.
  const named = selected.length === 1 ? selected[0] : models.find((candidate) => {
    const connection = connections.get(candidate.connectionId);
    return connection !== undefined && connection.modelKey === undefined && connection.label === candidate.operationKey;
  });
  const modelKey = (routed ?? named ?? [...connections.keys()].map((id) => models.find((candidate) => candidate.connectionId === id)).find((candidate) => candidate !== undefined))?.operationKey ?? hostedPick;
  // Which model to use is the owner's question, so it is asked before anything
  // Connect can settle by itself, such as a tool list that is still loading.
  if (modelKey === undefined && requiresModel) return models.length > 1 ? "model_selection_required" : undefined;
  // The agent calls Connect's stable `invoke`; the source operation stays an
  // address argument, so catalogue breadth never changes its MCP vocabulary.
  // The public MCP endpoint invokes the composed catalogue, whose revision is
  // a federated token rather than the local database revision. Ask that exact
  // owner for a current token before selecting the local canary candidate.
  const toolPage = withTools && catalogue !== undefined ? await catalogue.search({ resourceKind: "tool" }) : undefined;
  // A settled list with nothing in it is the owner's to fix: add a tool. "empty" is settled too:
  // no catalogue on either side. A degraded or changed page with nothing in it is still a wait.
  if (toolPage?.status === "empty" || toolPage?.status === "ready" && toolPage.total < 1) return "tools_not_configured";
  if (toolPage !== undefined && ((toolPage.status !== "ready" && toolPage.status !== "degraded") || toolPage.total < 1 || !Number.isSafeInteger(toolPage.authorityRevision) || toolPage.authorityRevision < 1)) return undefined;
  const selectedTool = withTools ? findCanaryTool(database) : undefined; const tool = selectedTool?.tool;
  // Tools exist, but none can be tried without details only the owner has.
  // A candidate that is merely being refreshed is a wait, not that.
  if (withTools && tool === undefined) return listCatalogueTools(database).some((row) => classifyCanaryTool(row) !== undefined) ? undefined : "tools_not_eligible";
  const origin = modelOrigin();
  if (origin.length === 0) return undefined;
  const catalogueRevision = toolPage?.authorityRevision ?? currentAuthorityRevision(database);
  const modelKeys = hosted.length > 0 ? hosted : [...new Set(models.map((candidate) => candidate.operationKey))].sort();
  const hostedModel = hosted.length > 0 ? { hostedModel: true as const } : {};
  if (modelKey === undefined) return { modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey: "mcp-only", toolUrl: `${origin}/mcp`, toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: tool!.connectionId, connectionGeneration: tool!.connectionGeneration, resourceKind: "tool", operationKey: tool!.operationKey }, catalogueRevision, input: selectedTool?.input ?? {} }, toolCanaryRetrySafe: selectedTool?.retrySafe === true };
  if (tool === undefined) return { modelOrigin: origin, tokenEnvName: connectTokenEnvName, modelKey, modelKeys, ...hostedModel };
  return { modelOrigin: origin, toolUrl: `${origin}/mcp`, tokenEnvName: connectTokenEnvName, modelKey, modelKeys, ...hostedModel, toolKey: "invoke", toolInvocation: { address: { schema: "ResourceAddressV1", authorityId: "local", connectionId: tool.connectionId, connectionGeneration: tool.connectionGeneration, resourceKind: "tool", operationKey: tool.operationKey }, catalogueRevision, input: selectedTool?.input ?? {} }, toolCanaryRetrySafe: selectedTool?.retrySafe === true };
};

};
