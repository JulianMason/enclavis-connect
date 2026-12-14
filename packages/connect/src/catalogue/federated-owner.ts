import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import type { Catalogue } from "./index.js";
import { toolPath } from "./tool-path.js";
import { createExpiringMap } from "../internal/expiring-map.js";
import { DEVICE_READS_ONLY } from "../internal/persistence/paired-device-store.js";
import type { InvocationInspectRequestV1, InvocationOutcomeV1, InvocationRequestV1, ResourceAddressV1, ResourceSummaryV1, ResumeRequestV1, SearchPageV1, SearchQueryV1 } from "../contracts/types.js";

interface RevisionSet { readonly local: number; readonly enclavis: number; readonly digest: string }
interface Cursor { readonly schema: "FederatedSearchCursorV1"; readonly revision: number; readonly digest: string; readonly offset: number; readonly query: Omit<SearchQueryV1, "cursor"> }
const maximumRevisions = 64;
const pageSize = 50;
const maximumAuthorityItems = 10_000;
// Result, resume, inspect, cancel and retry find Enclavis only by invocation id. An id stays while its
// invocation can still move, since a failed one can be retried, and a short while after it completes.
// Only so many stay at once.
const openInvocationLifetimeMs = 24 * 60 * 60_000;
const settledInvocationLifetimeMs = 15 * 60_000;
const maximumRemoteInvocations = 4096;
const key = randomBytes(32);
const digest = (value: string): string => createHash("sha256").update(value).digest("hex");
const sign = (payload: string): string => createHash("sha256").update(key).update(payload).digest("base64url");
const encode = (value: Cursor): string => { const payload = Buffer.from(JSON.stringify(value)).toString("base64url"); return `${payload}.${sign(payload)}`; };
const decode = (value: string): Cursor | undefined => {
  const [payload, signature, extra] = value.split("."); if (!payload || !signature || extra !== undefined) return undefined;
  const actual = Buffer.from(signature); const expected = Buffer.from(sign(payload)); if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) return undefined;
  try { const parsed = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as Cursor; return parsed.schema === "FederatedSearchCursorV1" && Number.isSafeInteger(parsed.revision) && parsed.revision > 0 && Number.isSafeInteger(parsed.offset) && parsed.offset >= 0 && typeof parsed.digest === "string" ? parsed : undefined; } catch { return undefined; }
};
// An Enclavis tool's path names its authority first, so it never reads as a tool on this Mac.
const remotePath = (item: ResourceSummaryV1): string => `enclavis.${toolPath(item)}`;
// Enclavis marks its default model with true; any other mark reads as none.
const withPath = ({ default: mark, ...item }: ResourceSummaryV1): ResourceSummaryV1 => ({ ...item, ...(mark === true ? { default: true } : {}), ...(item.address.resourceKind === "tool" ? { path: remotePath(item) } : {}) });
const ordered = (items: readonly ResourceSummaryV1[]): readonly ResourceSummaryV1[] => [...items].sort((a, b) => a.label.localeCompare(b.label) || a.address.authorityId.localeCompare(b.address.authorityId) || a.address.operationKey.localeCompare(b.address.operationKey));
const collect = async (owner: Catalogue, query: Omit<SearchQueryV1, "cursor">): Promise<SearchPageV1> => {
  const items: ResourceSummaryV1[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  let authorityRevision: number | undefined;
  let degradation: "authority_unavailable" | "source_unavailable" | "stale_projection" | "partial_catalogue" | undefined;
  while (true) {
    const page = await owner.search({ ...query, ...(cursor === undefined ? {} : { cursor }) });
    if (page.status === "catalogue_changed") return page;
    if (authorityRevision !== undefined && page.authorityRevision !== authorityRevision) return { schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: page.authorityRevision };
    authorityRevision = page.authorityRevision;
    items.push(...page.items);
    if (page.status === "degraded") degradation = page.degradation;
    if (page.total > maximumAuthorityItems || items.length > maximumAuthorityItems) return { schema: "SearchPageV1", status: "degraded", items: items.slice(0, maximumAuthorityItems), nextCursor: null, total: page.total, authorityRevision: page.authorityRevision, degradation: "partial_catalogue" };
    if (page.nextCursor === null) {
      if (items.length === 0 && page.status === "empty") return { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 };
      return degradation === undefined
        ? { schema: "SearchPageV1", status: "ready", items, nextCursor: null, total: items.length, authorityRevision: authorityRevision ?? 0 }
        : { schema: "SearchPageV1", status: "degraded", items, nextCursor: null, total: items.length, authorityRevision: authorityRevision ?? 0, degradation };
    }
    if (cursors.has(page.nextCursor)) return { schema: "SearchPageV1", status: "degraded", items, nextCursor: null, total: page.total, authorityRevision: page.authorityRevision, degradation: "partial_catalogue" };
    cursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }
};

export const createFederatedCatalogue = (root: Catalogue, enclavis: Catalogue): Catalogue => {
  let revision = 0; let currentDigest = ""; const revisions = new Map<number, RevisionSet>(); const remoteInvocations = createExpiringMap<true>(openInvocationLifetimeMs, maximumRemoteInvocations);
  const remember = (localRevision: number, enclavisRevision: number): number => {
    const nextDigest = digest(JSON.stringify({ localRevision, enclavisRevision }));
    if (nextDigest !== currentDigest) { currentDigest = nextDigest; revision += 1; revisions.set(revision, { local: localRevision, enclavis: enclavisRevision, digest: nextDigest }); while (revisions.size > maximumRevisions) revisions.delete(revisions.keys().next().value!); }
    return revision;
  };
  const setFor = (requested: number): RevisionSet | undefined => revisions.get(requested);
  // An empty page says revision 0 by contract, which is no news about the authority. Keeping the
  // last real revision lets a models page and a tools page of one catalogue share a composite.
  const known = { local: 0, enclavis: 0 };
  const revisionOf = (page: SearchPageV1, authority: keyof typeof known): number => page.status === "empty" ? known[authority] : (known[authority] = page.authorityRevision);
  const track = (outcome: InvocationOutcomeV1): InvocationOutcomeV1 => { remoteInvocations.set(outcome.invocationId, true, outcome.status === "completed" ? settledInvocationLifetimeMs : openInvocationLifetimeMs); return outcome.status === "continuation" ? { ...outcome, authorityId: "enclavis" } : outcome.status === "completed" && outcome.output.kind === "artifact" ? { ...outcome, output: { ...outcome.output, authorityId: "enclavis" } } : outcome; };
  const useRemote = (request: { readonly authorityId?: string; readonly invocationId?: string }): boolean => request.authorityId === "enclavis" || request.invocationId !== undefined && remoteInvocations.has(request.invocationId);
  // A project's view shares this revision state; its local side is the local owner's view of that project. Enclavis tools are not kept to projects.
  const view = (local: Catalogue): Catalogue => {
    const ownerForAddress = (address: ResourceAddressV1): Catalogue => address.authorityId === "enclavis" ? enclavis : local;
    return {
      search: async (query: SearchQueryV1): Promise<SearchPageV1> => {
        const supplied = query.cursor === undefined ? undefined : decode(query.cursor); const baseQuery = supplied?.query ?? Object.fromEntries(Object.entries(query).filter(([name]) => name !== "cursor"));
        if (query.cursor !== undefined && supplied === undefined) return { schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: revision };
        const [localPage, remotePage] = await Promise.all([collect(local, baseQuery), collect(enclavis, baseQuery)]);
        const composite = remember(revisionOf(localPage, "local"), revisionOf(remotePage, "enclavis")); const set = setFor(composite)!;
        if (supplied !== undefined && (supplied.revision !== composite || supplied.digest !== set.digest)) return { schema: "SearchPageV1", status: "catalogue_changed", items: [], nextCursor: null, total: 0, authorityRevision: composite };
        const items = ordered([...localPage.items, ...remotePage.items.map(withPath)]); const offset = supplied?.offset ?? 0; const page = items.slice(offset, offset + Math.min(Math.max(baseQuery.limit ?? pageSize, 1), pageSize)); const nextOffset = offset + page.length; const nextCursor = nextOffset < items.length ? encode({ schema: "FederatedSearchCursorV1", revision: composite, digest: set.digest, offset: nextOffset, query: baseQuery }) : null;
        if (items.length === 0 && localPage.status === "empty" && remotePage.status === "empty") return { schema: "SearchPageV1", status: "empty", items: [], nextCursor: null, total: 0, authorityRevision: 0 };
        const degraded = localPage.status === "degraded" || remotePage.status === "degraded";
        return degraded ? { schema: "SearchPageV1", status: "degraded", items: page, nextCursor, total: items.length, authorityRevision: composite, degradation: localPage.status === "degraded" ? localPage.degradation : remotePage.status === "degraded" ? remotePage.degradation : "partial_catalogue" } : { schema: "SearchPageV1", status: "ready", items: page, nextCursor, total: items.length, authorityRevision: composite };
      },
      describe: async (address, requestedRevision, attachmentId) => { const set = setFor(requestedRevision); if (set === undefined) return { schema: "ResourceDescriptionV1", status: "not_found", address, reason: "stale_revision" }; return ownerForAddress(address).describe(address, address.authorityId === "enclavis" ? set.enclavis : set.local, attachmentId); },
      explainPolicy: async (query) => { const set = setFor(query.catalogueRevision); if (set === undefined) return { schema: "PolicyExplanationV1", status: "failed", agentId: query.agentId, catalogueRevision: query.catalogueRevision, address: query.address, reason: "stale_catalogue", message: "The federated catalogue changed" }; return ownerForAddress(query.address).explainPolicy({ ...query, catalogueRevision: query.address.authorityId === "enclavis" ? set.enclavis : set.local }); },
      invoke: async (request: InvocationRequestV1, budgetMs?: number) => { const set = setFor(request.catalogueRevision); if (set === undefined) return { schema: "InvocationResultV1", status: "failed", invocationId: digest(JSON.stringify(request)), reason: "stale_address", message: "The federated catalogue changed" }; if (request.address.authorityId === "enclavis" && local.readsOnly?.(request.attachmentId) === true) return { schema: "InvocationResultV1", status: "failed", invocationId: digest(JSON.stringify(request)), reason: "permission_denied", message: DEVICE_READS_ONLY }; const outcome = await ownerForAddress(request.address).invoke({ ...request, catalogueRevision: request.address.authorityId === "enclavis" ? set.enclavis : set.local }, budgetMs); return request.address.authorityId === "enclavis" ? track(outcome) : outcome; },
      execute: (request, budgetMs) => local.execute(request, budgetMs),
      ...(local.propose === undefined ? {} : { propose: local.propose }),
      ...(local.proposeSchedule === undefined ? {} : { proposeSchedule: local.proposeSchedule }),
      ...(local.sessions === undefined ? {} : { sessions: local.sessions }),
      ...(local.toolFiles === undefined || local.saveTool === undefined ? {} : { toolFiles: local.toolFiles, saveTool: local.saveTool }),
      // Found at the local revision now, then named by the composite revision invoke and describe read.
      // An Enclavis path is found in that authority's own search for this harness, so a listed Enclavis tool is called as search shows it.
      ...(local.locate === undefined ? {} : { locate: async (target, attachmentId) => {
        const found = await local.locate!(target, attachmentId);
        if (found.status === "found") return { ...found, catalogueRevision: remember(found.catalogueRevision, known.enclavis) };
        if (typeof target !== "string" || !target.startsWith("enclavis.")) return found;
        const remote = await collect(enclavis, { resourceKind: "tool", attachmentId });
        const hit = remote.status === "catalogue_changed" ? undefined : remote.items.find((item) => remotePath(item) === target);
        return hit === undefined ? found : { status: "found", address: hit.address, catalogueRevision: remember(known.local, revisionOf(remote, "enclavis")) };
      } }),
      ...(local.toolSkills === undefined ? {} : { toolSkills: local.toolSkills }),
      ...(local.librarySkills === undefined ? {} : { librarySkills: local.librarySkills }),
      ...(local.toolScreens === undefined ? {} : { toolScreens: local.toolScreens }),
      ...(local.screenData === undefined ? {} : { screenData: local.screenData }),
      ...(local.requests === undefined ? {} : { requests: local.requests }),
      ...(local.reach === undefined ? {} : { reach: local.reach }),
      ...(local.events === undefined ? {} : { events: local.events }),
      resume: async (request: ResumeRequestV1, onAnswer) => {
        if (!useRemote(request)) return local.resume(request, onAnswer);
        if (onAnswer) return { schema: "InvocationResultV1", status: "failed", invocationId: request.invocationId, reason: "invalid_request", message: "The local approval changed" };
        return track(await enclavis.resume(request));
      },
      inspect: (request: InvocationInspectRequestV1) => useRemote(request) ? enclavis.inspect(request) : local.inspect(request),
      cancel: async (request) => { const outcome = useRemote(request) ? await enclavis.cancel(request) : await local.cancel(request); return useRemote(request) && outcome.schema === "InvocationResultV1" ? track(outcome) : outcome; },
      retry: async (request) => { const outcome = useRemote(request) ? await enclavis.retry(request) : await local.retry(request); return useRemote(request) && outcome.schema === "InvocationResultV1" ? track(outcome) : outcome; },
      result: async (invocationId, continuationId, attachmentId) => remoteInvocations.has(invocationId) ? track(await enclavis.result(invocationId, continuationId, attachmentId)) : local.result(invocationId, continuationId, attachmentId),
      ...(local.forProject === undefined ? {} : { forProject: (projectId: string) => view(local.forProject!(projectId)) }),
      ...(local.availableHere === undefined ? {} : { availableHere: local.availableHere }),
      ...(local.readsOnly === undefined ? {} : { readsOnly: local.readsOnly }),
    };
  };
  return view(root);
};
