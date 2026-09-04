import { afterEach, describe, expect, it, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { policyForToolRecipe } from "../../packages/connect/src/internal/catalogue/tool-policy.js";
import { openOwnerDatabase } from "../../packages/connect/src/internal/persistence/owner-database.js";
import { insertStagedAttachment, settleStagedAttachment } from "../../packages/connect/src/internal/persistence/attachment-store.js";
import { insertStagedToolConnection, replaceCatalogueTools, settleStagedToolConnection } from "../../packages/connect/src/internal/persistence/tool-connection-store.js";
import { createLocalCatalogue } from "../../packages/connect/src/catalogue/local-owner.js";
import { dispatchProductControl, type ProductControlContinuationOwner } from "../../packages/connect/src/internal/control/product-control.js";
import type { CredentialStore } from "../../packages/connect/src/internal/credentials/os-credential-store.js";
import type { SurfaceCallerV1 } from "../../packages/connect/src/internal/control/surface-session-authority.js";
import type { WireObject, WireValue } from "../../packages/connect/src/internal/agents/wire-value.js";
import type { CatalogueSearchQueryV1 } from "../../packages/connect/src/catalogue/search-query.js";
import type { PolicyExplanationAvailableV1, PolicyExplanationQueryV1, PolicyExplanationV1 } from "../../packages/connect/src/catalogue/policy-explanation.js";
import type { SearchPageV1 } from "../../packages/connect/src/contracts/types.js";

describe("tool approval policy", () => {
  it("allows only declared read methods and keeps unknown operations behind approval", () => {
    expect(policyForToolRecipe('{"method":"GET"}')).toBe("allow");
    expect(policyForToolRecipe('{"method":"head"}')).toBe("allow");
    expect(policyForToolRecipe('{"method":"POST"}')).toBe("require_approval");
    expect(policyForToolRecipe('{"schema":"GraphqlDeliveryRecipeV1","kind":"query"}')).toBe("allow");
    expect(policyForToolRecipe('{"schema":"GraphqlDeliveryRecipeV1","kind":"mutation"}')).toBe("require_approval");
    expect(policyForToolRecipe('{"schema":"McpDeliveryRecipeV1","operationKey":"declared-read","readOnly":true}')).toBe("allow");
    expect(policyForToolRecipe('{"schema":"McpDeliveryRecipeV1","operationKey":"unclassified","readOnly":false}')).toBe("require_approval");
    expect(policyForToolRecipe('{"schema":"GovernedWebsiteDeliveryRecipeV1","operationKey":"website.read","origin":"https://example.com"}')).toBe("allow");
    expect(policyForToolRecipe('{"schema":"McpDeliveryV1"}')).toBe("require_approval");
    expect(policyForToolRecipe(undefined)).toBe("require_approval");
  });
});

const cleanup: Array<() => void> = [];
afterEach(() => { for (const remove of cleanup.splice(0).reverse()) remove(); });

const address = (operationKey: string) => ({ schema: "ResourceAddressV1" as const, authorityId: "local" as const, connectionId: "source", connectionGeneration: 1, resourceKind: "tool" as const, operationKey });

const owner = () => {
  const directory = mkdtempSync(join(tmpdir(), "connect-policy-explanation-"));
  cleanup.push(() => rmSync(directory, { recursive: true, force: true }));
  const database = openOwnerDatabase(join(directory, "connect.sqlite"));
  cleanup.push(() => database.close());
  const at = new Date(0).toISOString();
  insertStagedToolConnection(database.database, { connectionId: "source", protocol: "mcp", source: "https://source.example/mcp", label: "Source", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined, accountLabel: undefined, planId: "source-plan", planDigest: "s".repeat(64), revision: 1 }, at);
  replaceCatalogueTools(database.database, "source", [
    { connectionId: "source", connectionGeneration: 1, operationKey: "countries", label: "Countries", description: "List countries", inputSchema: "{}", deliveryRecipe: '{"schema":"McpDeliveryRecipeV1","operationKey":"countries","readOnly":true}' },
    { connectionId: "source", connectionGeneration: 1, operationKey: "google-books", label: "Google Books", description: "Search books", inputSchema: "{}", deliveryRecipe: '{"schema":"McpDeliveryRecipeV1","operationKey":"google-books","readOnly":true}' },
    { connectionId: "source", connectionGeneration: 1, operationKey: "purchase", label: "Purchase", description: "Buy an item", inputSchema: "{}", deliveryRecipe: '{"schema":"McpDeliveryRecipeV1","operationKey":"purchase","readOnly":true,"requiredCapability":"financial"}' },
    { connectionId: "source", connectionGeneration: 1, operationKey: "approval-floor", label: "Approval floor", description: "Needs approval", inputSchema: "{}", deliveryRecipe: '{"schema":"McpDeliveryRecipeV1","operationKey":"approval-floor","readOnly":false}' },
  ], at);
  settleStagedToolConnection(database.database, "source", at);
  database.database.prepare("INSERT INTO toolkit_generations (toolkit_id, generation, slug, label, default_action, rules_json, lifecycle_state, plan_id, plan_digest, created_at, capabilities_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run("review", 1, "review", "Review Toolkit", "block", JSON.stringify([
    { ruleId: "countries-allow", position: 0, selector: { schema: "ToolkitSelectorV1", connectionId: "source", resourceKind: "tool", operationKey: { kind: "exact", value: "countries" } }, action: "allow" },
    { ruleId: "approval-floor-allow", position: 1, selector: { schema: "ToolkitSelectorV1", connectionId: "source", resourceKind: "tool", operationKey: { kind: "exact", value: "approval-floor" } }, action: "allow" },
  ]), "active", "toolkit-plan", "t".repeat(64), at, "[]");
  insertStagedAttachment(database.database, { attachmentId: "attachment-1", agentId: "agent-1", toolkitId: "review", generation: 1, lifecycleState: "staging", binaryPath: "/bin/agent", binaryVersion: "1", configPath: "/tmp/agent.json", sourceDigest: "a".repeat(64), managedDigest: "b".repeat(64), restoreDigest: "c".repeat(64), restoreBytes: undefined, modelCanary: "pending", toolCanary: "pending", planId: "attachment-plan", planDigest: "p".repeat(64) }, at);
  settleStagedAttachment(database.database, "attachment-1", "pass", "pass", { restoreDigest: "c".repeat(64), restoreBytes: undefined }, at);
  const credentials: CredentialStore = { put: async () => undefined, read: async () => undefined, present: async () => false, remove: async () => undefined };
  return { database, catalogue: createLocalCatalogue({ database: database.database, credentials, tools: { callTool: async () => ({ outcome: "refused" as const, message: "must not dispatch" }) } }) };
};

describe("Catalogue policy explanation", () => {
  it("resolves matched rules, Toolkit defaults, source minimums and capability exclusion without an invocation", async () => {
    const fixture = owner();
    const countries = await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: address("countries"), catalogueRevision: 1 });
    expect(countries).toMatchObject({ status: "available", visible: true, action: "allow", toolkitAction: "allow", sourceMinimum: "allow", effectiveReason: "toolkit_and_source", toolkitId: "review", toolkitGeneration: 1, toolkitLabel: "Review Toolkit", attachmentGeneration: 1, operationLabel: "Countries", policySource: "matched_rule", matchedRule: { ruleId: "countries-allow", action: "allow" } });
    const books = await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: address("google-books"), catalogueRevision: 1 });
    expect(books).toMatchObject({ status: "available", visible: false, action: "block", policySource: "toolkit_default", operationKey: "google-books" });
    const purchase = await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: address("purchase"), catalogueRevision: 1 });
    expect(purchase).toMatchObject({ status: "available", visible: false, action: "block", toolkitAction: "block", effectiveReason: "missing_capability", requiredCapability: "financial", capabilityIncluded: false });
    const approvalFloor = await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: address("approval-floor"), catalogueRevision: 1 });
    expect(approvalFloor).toMatchObject({ status: "available", action: "require_approval", toolkitAction: "allow", sourceMinimum: "require_approval", effectiveReason: "source_minimum" });
    expect(fixture.database.database.prepare("SELECT COUNT(*) AS count FROM invocations").get()).toEqual({ count: 0 });
  });

  it("fails closed for stale revisions, missing operations and unattached agents", async () => {
    const fixture = owner();
    expect(await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: address("countries"), catalogueRevision: 2 })).toMatchObject({ status: "failed", reason: "stale_catalogue" });
    expect(await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: { ...address("countries"), authorityId: "enclavis" }, catalogueRevision: 1 })).toMatchObject({ status: "failed", reason: "unknown_address" });
    expect(await fixture.catalogue.explainPolicy({ agentId: "agent-1", address: address("missing"), catalogueRevision: 1 })).toMatchObject({ status: "failed", reason: "missing_operation" });
    expect(await fixture.catalogue.explainPolicy({ agentId: "unknown", address: address("countries"), catalogueRevision: 1 })).toMatchObject({ status: "failed", reason: "unattached_agent" });
  });
});

describe("Product Control policy explanation transport", () => {
  const raw = (input: WireValue): WireObject => ({ schema: "connect.control.v1", operation: "query", actionId: "catalogue.explain_policy", input });
  const explanation = (query: PolicyExplanationQueryV1): PolicyExplanationAvailableV1 => ({
    schema: "PolicyExplanationV1", status: "available", agentId: query.agentId, attachmentId: "attachment-1", attachmentGeneration: 1,
    catalogueRevision: query.catalogueRevision, address: query.address, operationKey: query.address.operationKey, operationLabel: "Countries",
    operationDescription: "List countries", toolkitId: "review", toolkitGeneration: 1, toolkitLabel: "Review Toolkit", visible: true,
    action: "allow", toolkitAction: "allow", sourceMinimum: "allow", effectiveReason: "toolkit_and_source", policySource: "toolkit_default",
  });
  const continuation: ProductControlContinuationOwner = { inspect: vi.fn(), resume: vi.fn(), cancel: vi.fn(), retry: vi.fn(), search: vi.fn(async (): Promise<SearchPageV1> => ({ schema: "SearchPageV1", status: "ready", items: [{ address: address("countries"), label: "Countries", sourceLabel: "Source", description: "List countries" }], nextCursor: null, total: 1, authorityRevision: 1 })), explainPolicy: vi.fn(async (query: PolicyExplanationQueryV1): Promise<PolicyExplanationV1> => query.address.authorityId === "local" ? explanation(query) : { schema: "PolicyExplanationV1", status: "failed", agentId: query.agentId, catalogueRevision: query.catalogueRevision, address: query.address, reason: "unknown_address", message: "the requested address is not owned by this catalogue" }) };
  const run = (input: WireValue, caller: SurfaceCallerV1 = { kind: "local-control" }) => dispatchProductControl(raw(input), async () => undefined, undefined, () => true, undefined, continuation, undefined, caller);
  it("preserves exact fields, bounds addresses and routes only human callers", async () => {
    const valid = await run({ agentId: "agent-1", address: address("countries"), catalogueRevision: 1 }, { kind: "local-control" });
    expect(valid.status).toBe(200);
    expect(continuation.explainPolicy).toHaveBeenCalledTimes(1);
    const invalid = await run({ agentId: "agent-1", address: address("countries"), catalogueRevision: 1, extra: true }, { kind: "local-control" });
    expect(invalid.status).toBe(400);
    const browser = await run({ agentId: "agent-1", address: address("countries"), catalogueRevision: 1 }, { kind: "browser-local-user", surfaceSessionId: "session", generation: 1, identity: "user" });
    expect(browser.status).toBe(200);
    const maxOperationKey = "k".repeat(512);
    expect((await run({ agentId: "agent-1", address: address("k".repeat(256)), catalogueRevision: 1 })).status).toBe(200);
    expect((await run({ agentId: "agent-1", address: address("k".repeat(257)), catalogueRevision: 1 })).status).toBe(200);
    expect((await run({ agentId: "agent-1", address: address(maxOperationKey), catalogueRevision: 1 })).status).toBe(200);
    expect((await run({ agentId: "agent-1", address: address(`${maxOperationKey}x`), catalogueRevision: 1 })).status).toBe(400);
    const remote = await run({ agentId: "agent-1", address: { ...address("countries"), authorityId: "enclavis" }, catalogueRevision: 1 });
    expect(remote.status).toBe(200);
    expect(JSON.parse(remote.body)).toMatchObject({ schema: "PolicyExplanationV1", status: "failed", reason: "unknown_address" });
    const callsBeforeAttachment = vi.mocked(continuation.explainPolicy).mock.calls.length;
    const attachment = await run({ agentId: "agent-1", address: address("countries"), catalogueRevision: 1 }, { kind: "local-control", identity: "attachment-1" });
    expect(attachment.status).toBe(403);
    expect(JSON.parse(attachment.body)).toEqual({ error: "local_user_required" });
    expect(vi.mocked(continuation.explainPolicy).mock.calls).toHaveLength(callsBeforeAttachment);
  });
});

describe("Product Control catalogue search transport", () => {
  const raw = (input: WireValue): WireObject => ({ schema: "connect.control.v1", operation: "query", actionId: "catalogue.search", input });
  const page = (query: CatalogueSearchQueryV1): SearchPageV1 => ({ schema: "SearchPageV1", status: "ready", items: [{ address: address("countries"), label: "Countries", sourceLabel: query.sourceLabel ?? "Source", description: "List countries" }], nextCursor: null, total: 1, authorityRevision: 7 });
  const continuation: ProductControlContinuationOwner = { inspect: vi.fn(), resume: vi.fn(), cancel: vi.fn(), retry: vi.fn(), explainPolicy: vi.fn(), search: vi.fn(async (query: CatalogueSearchQueryV1) => page(query)) };
  const run = (input: WireValue, caller: SurfaceCallerV1 = { kind: "local-control" }) => dispatchProductControl(raw(input), async () => undefined, undefined, () => true, undefined, continuation, undefined, caller);

  it("registers, describes, canonicalizes exact input and routes human callers", async () => {
    const discovery = await dispatchProductControl({ schema: "connect.control.v1", operation: "discover" }, async () => undefined);
    expect(discovery.body).toContain("catalogue.search");
    const described = await dispatchProductControl({ schema: "connect.control.v1", operation: "describe", actionId: "catalogue.search" }, async () => undefined);
    expect(JSON.parse(described.body)).toMatchObject({ actionId: "catalogue.search", effect: "owner.query", owner: "Catalogue", inputContract: "CatalogueSearchQueryV1" });
    const validInput = { text: " Countries ", resourceKind: "tool", sourceLabel: "Source Exact", cursor: "signed.cursor" };
    const valid = await run(validInput);
    expect(valid.status).toBe(200);
    expect(vi.mocked(continuation.search)).toHaveBeenCalledWith(validInput);
    expect(JSON.parse(valid.body)).toMatchObject({ schema: "SearchPageV1", status: "ready", authorityRevision: 7, items: [{ address: { schema: "ResourceAddressV1", operationKey: "countries" }, sourceLabel: "Source Exact" }] });
    expect((await run({ ...validInput, attachmentId: "attachment-1" })).status).toBe(400);
    expect((await run({ ...validInput, extra: true })).status).toBe(400);
    expect((await run({ resourceKind: "other" })).status).toBe(400);
    const callsBeforeDenied = vi.mocked(continuation.search).mock.calls.length;
    expect((await run(validInput, { kind: "local-control", identity: "attachment-1" })).status).toBe(403);
    expect(vi.mocked(continuation.search)).toHaveBeenCalledTimes(callsBeforeDenied);
    expect((await run(validInput, { kind: "browser-local-user", surfaceSessionId: "session", generation: 1, identity: "user" })).status).toBe(200);
  });

  it("dispatches to the Catalogue owner page contract", async () => {
    const fixture = owner();
    const result = await dispatchProductControl(raw({ resourceKind: "tool", sourceLabel: "Source" }), async () => undefined, undefined, () => true, undefined, fixture.catalogue, undefined, { kind: "local-control" });
    const body: SearchPageV1 = JSON.parse(result.body);
    expect(body).toMatchObject({ schema: "SearchPageV1", status: "ready", authorityRevision: 1 });
    expect(body.items.some((item) => item.address.operationKey === "countries" && item.address.schema === "ResourceAddressV1" && item.address.connectionId === "source" && item.address.resourceKind === "tool" && item.sourceLabel === "Source")).toBe(true);
  });
});

describe("Product Control catalogue search owner paging", () => {
  it("preserves bounded pages and rejects a cursor after the authority revision changes", async () => {
    const fixture = owner();
    const at = new Date(0).toISOString();
    replaceCatalogueTools(fixture.database.database, "source", Array.from({ length: 51 }, (_, index) => ({ connectionId: "source", connectionGeneration: 1, operationKey: `tool-${index}`, label: `Tool ${index}`, description: "A tool", inputSchema: "{}", deliveryRecipe: `{"schema":"McpDeliveryRecipeV1","operationKey":"tool-${index}","readOnly":true}` })), at);
    const first = await fixture.catalogue.search({ resourceKind: "tool", sourceLabel: "Source" });
    expect(first).toMatchObject({ schema: "SearchPageV1", status: "ready", total: 51, authorityRevision: 1, nextCursor: expect.any(String) });
    expect(first.items).toHaveLength(50);
    expect(await fixture.catalogue.search({ resourceKind: "tool", sourceLabel: "source" })).toMatchObject({ schema: "SearchPageV1", status: "ready", total: 0, items: [] });
    insertStagedToolConnection(fixture.database.database, { connectionId: "source-2", protocol: "mcp", source: "https://source-2.example/mcp", label: "Source 2", enabled: true, generation: 1, lifecycleState: "staging", credentialKind: "none", credentialLocator: undefined, accountLabel: undefined, planId: "source-2-plan", planDigest: "2".repeat(64), revision: 2 }, at);
    settleStagedToolConnection(fixture.database.database, "source-2", at);
    expect(await fixture.catalogue.search({ resourceKind: "tool", sourceLabel: "Source", cursor: first.nextCursor! })).toMatchObject({ schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: 2 });
  });
});
