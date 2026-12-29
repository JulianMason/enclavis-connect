/*
 * The cloud computer's Connect takes what its Mac handed over: the same connections with their
 * secrets in this Connect's own store, the same Toolkits and rules, the same memory, and the same
 * harnesses turned on through the normal attach. It keeps a record of what it took, with no secret
 * in it, so it can tell what it changed itself, follow the Mac's next change and remove it all again.
 */
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { AgentAccess } from "../../agent-access/index.js";
import type { Connections } from "../../connections/index.js";
import type { AgentCommandV1, ConnectionPlanV1, ConnectionResultV1, ToolkitSummaryV1 } from "../../contracts/types.js";
import { createOwnerConfirmation } from "../../contracts/validation.js";
import type { Toolkits } from "../../toolkits/index.js";
import { onPath } from "../agents/adapters/agent-binary.js";
import { canonicalJson } from "../canonical-json.js";
import { forgetHarnessSignIns, harnessReference, harnessSignIn, type BorrowingCredentialStore } from "../credentials/harness-sign-ins.js";
import { credentialLocator, type CredentialLocator } from "../credentials/os-credential-store.js";
import { nextAuthorityRevision } from "../persistence/authority-revision.js";
import { rebuildCanaryCandidateProjection } from "../persistence/tool-connection-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { secretKind, SETTINGS, type HandedToolkit, type HandoverParts, type Row, type SettingsTable } from "./handover-parts.js";

/** What remote run sends this Connect: the parts, and each harness with whether the Mac has it on. */
export interface HandoverTake { readonly parts: HandoverParts; readonly harnesses: readonly { readonly agentId: string; readonly name: string; readonly cli: string; readonly on: boolean; readonly toolkit?: string }[] }
export interface GuestHandover {
  take(given: HandoverTake, confirmationContext: string): Promise<{ readonly lines: readonly string[]; readonly missing: readonly string[] }>;
  wipe(confirmationContext: string): Promise<{ readonly lines: readonly string[] }>;
}

interface Kept {
  toolkits: Record<string, { readonly handed: string; readonly before: HandedToolkit | null }>;
  settings: Partial<Record<SettingsTable, readonly Row[]>>;
  connections: Record<string, { readonly kind: "tool" | "model"; readonly label: string; readonly sha: string; readonly locator?: string; readonly secretKind?: CredentialLocator["kind"]; readonly secret?: string }>;
  memory: { readonly sha: string; readonly ids: readonly number[] };
  harnesses: string[];
  /** Each model source the handover added from a harness sign in here, by connection id, with the sign in's source. */
  signIns: Record<string, string>;
}
const empty = (): Kept => ({ toolkits: {}, settings: {}, connections: {}, memory: { sha: "", ids: [] }, harnesses: [], signIns: {} });
const whyNot = (ready: ConnectionPlanV1, done: ConnectionResultV1 | undefined): string => ready.status === "rejected" ? ready.cause ?? ready.reason : ready.status === "expired" ? ready.reason : done?.status === "rejected" ? done.detail ?? done.reason : done?.status ?? "";
const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const bodyOf = (kit: Pick<ToolkitSummaryV1, "slug" | "label" | "defaultAction" | "capabilities" | "rules">): HandedToolkit => ({ slug: kit.slug, label: kit.label, defaultAction: kit.defaultAction, capabilities: kit.capabilities, rules: kit.rules });
const canon = (value: unknown): string => canonicalJson(value) ?? JSON.stringify(value);
const columnsOf = (database: DatabaseSync, table: string): Set<string> => new Set((database.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((column) => column.name));
/* Only names this database has are used, so a column name from the Mac never reaches SQL unchecked. */
const insertRow = (database: DatabaseSync, table: string, row: Row, verb = "INSERT"): number => {
  const have = columnsOf(database, table);
  const entries = Object.entries(row).filter(([column]) => have.has(column));
  return Number(database.prepare(`${verb} INTO ${table} (${entries.map(([column]) => column).join(", ")}) VALUES (${entries.map(() => "?").join(", ")})`).run(...entries.map(([, value]) => value)).lastInsertRowid);
};
const deleteMatching = (database: DatabaseSync, table: string, row: Row): void => {
  const entries = Object.entries(row).filter(([column]) => columnsOf(database, table).has(column));
  database.prepare(`DELETE FROM ${table} WHERE ${entries.map(([column]) => `${column} IS ?`).join(" AND ")}`).run(...entries.map(([, value]) => value));
};
const transaction = (database: DatabaseSync, work: () => void): void => {
  database.exec("BEGIN IMMEDIATE");
  try { work(); database.exec("COMMIT"); } catch (error) { database.exec("ROLLBACK"); throw error; }
};
const isRow = (value: unknown): value is Row => typeof value === "object" && value !== null && !Array.isArray(value);
const valid = (given: HandoverTake): boolean => isRow(given) && isRow(given.parts) && Array.isArray(given.harnesses) && Array.isArray(given.parts.toolkits) && Array.isArray(given.parts.connections) && Array.isArray(given.parts.memory) && isRow(given.parts.settings)
  && given.parts.connections.every((item) => isRow(item) && (item.kind === "tool" || item.kind === "model") && isRow(item.row) && typeof item.row.connection_id === "string" && Number.isSafeInteger(item.row.generation) && Array.isArray(item.catalogue) && item.catalogue.every(isRow) && (item.secret === undefined || typeof item.secret === "string"))
  && Object.keys(SETTINGS).every((table) => Array.isArray(given.parts.settings[table as SettingsTable]) && given.parts.settings[table as SettingsTable].every(isRow)) && given.parts.memory.every(isRow);

export interface GuestHandoverOptions { readonly database: DatabaseSync; readonly credentials: BorrowingCredentialStore; readonly connections: Connections; readonly toolkits: Toolkits; readonly agentAccess: AgentAccess; readonly dataDirectory: string }

export const createGuestHandover = ({ database, credentials, connections, toolkits, agentAccess, dataDirectory }: GuestHandoverOptions): GuestHandover => {
  const file = join(dataDirectory, "handed-over.json");
  const read = (): Kept => { try { return { ...empty(), ...JSON.parse(readFileSync(file, "utf8")) as Partial<Kept> }; } catch { return empty(); } };
  const save = (kept: Kept): void => { mkdirSync(dataDirectory, { recursive: true, mode: 0o700 }); writeFileSync(file, `${JSON.stringify(kept)}\n`, { mode: 0o600 }); };
  const confirmed = (confirmationContext: string) => (ready: { readonly planId: string; readonly planDigest: string }) => createOwnerConfirmation({ planId: ready.planId, planDigest: ready.planDigest, decision: "approve", confirmationContext, confirmedAt: new Date().toISOString() });
  /* What the store holds, as it was put: a borrowed harness sign-in stays its pointer. */
  const stored = async (locator: CredentialLocator): Promise<string | undefined> => {
    const borrowed = await credentials.borrowed(locator).catch(() => undefined);
    return borrowed !== undefined ? harnessReference(borrowed.source) : await credentials.read(locator).catch(() => undefined);
  };
  const liveKits = async (): Promise<readonly ToolkitSummaryV1[]> => (await toolkits.snapshot({})).toolkits;

  const putKit = async (body: HandedToolkit, confirm: ReturnType<typeof confirmed>): Promise<boolean> => {
    const current = (await liveKits()).find((kit) => kit.slug === body.slug);
    const ready = await toolkits.prepare(current === undefined ? { kind: "create", ...body } : { kind: "update", toolkitId: current.toolkitId, generation: current.generation, ...body }, undefined);
    return ready.status === "ready" && (await toolkits.apply(ready.planId, confirm(ready))).status === "applied";
  };
  /* A Toolkit goes back to how it was before the Mac's copy, unless it was changed here since. */
  const revertKit = async (slug: string, held: Kept["toolkits"][string], confirm: ReturnType<typeof confirmed>): Promise<void> => {
    const current = (await liveKits()).find((kit) => kit.slug === slug);
    if (current === undefined || canon(bodyOf(current)) !== held.handed) return;
    if (held.before !== null) { await putKit(held.before, confirm); return; }
    const ready = await toolkits.prepare({ kind: "delete", toolkitId: current.toolkitId, generation: current.generation }, undefined);
    if (ready.status === "ready") await toolkits.apply(ready.planId, confirm(ready));
  };
  const turn = async (command: AgentCommandV1, confirm: ReturnType<typeof confirmed>): Promise<string | undefined> => {
    const plan = await agentAccess.prepare(command, undefined);
    if (plan.status !== "ready") return "detail" in plan && plan.detail !== undefined ? plan.detail : plan.reason;
    const done = await agentAccess.apply(plan.planId, confirm(plan));
    if (done.status === "rolled_back") return [done.reason, done.reason === "mcp_canary_failed" ? undefined : done.canaryDetail?.model, done.reason === "model_canary_failed" ? undefined : done.canaryDetail?.tool].filter((part) => part !== undefined).join("; ");
    return ["applied", "acquired", "updated", "detached"].includes(done.status) ? undefined : "detail" in done && typeof done.detail === "string" ? done.detail : "reason" in done ? String(done.reason) : done.status;
  };
  /* A connection's rows and its secret go, unless this computer renewed the secret since. Then both stay. */
  const dropConnection = async (id: string, held: Kept["connections"][string], always: boolean): Promise<boolean> => {
    const locator = held.locator === undefined ? undefined : { kind: held.secretKind ?? "api_key", account: held.locator };
    const now = locator === undefined ? undefined : await stored(locator);
    if (!always && now !== undefined && held.secret !== undefined && sha(now) !== held.secret) return false;
    if (locator !== undefined) await credentials.remove(locator);
    transaction(database, () => {
      database.prepare(`DELETE FROM ${held.kind}_connections WHERE connection_id = ?`).run(id);
      database.prepare("DELETE FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' AND operation_id LIKE 'handover-%'").run(id);
    });
    return true;
  };

  const takeConnections = async (parts: HandoverParts, kept: Kept, lines: string[]): Promise<void> => {
    const at = new Date().toISOString();
    for (const handed of parts.connections) {
      const id = String(handed.row.connection_id);
      const generation = Number(handed.row.generation);
      const kind = handed.row.credential_kind === "api_key" ? secretKind(handed.row) : undefined;
      const locator = kind === undefined ? undefined : credentialLocator(id, kind, generation);
      const rowSha = sha(canon({ row: handed.row, catalogue: handed.catalogue, authorize: handed.authorize ?? null }));
      const held = kept.connections[id];
      const there = database.prepare(`SELECT 1 FROM ${handed.kind}_connections WHERE connection_id = ?`).get(id) !== undefined;
      if (held?.sha !== rowSha || !there) {
        transaction(database, () => {
          database.prepare(`DELETE FROM ${handed.kind}_connections WHERE connection_id = ?`).run(id);
          insertRow(database, `${handed.kind}_connections`, { ...handed.row, authority_id: "local", credential_locator: locator?.account ?? null, plan_id: `handover-${sha(`${id} ${generation}`).slice(0, 32)}`, plan_digest: rowSha, revision: nextAuthorityRevision(database), created_at: at, updated_at: at });
          for (const item of handed.catalogue) insertRow(database, `${handed.kind}_catalogue`, { ...item, connection_id: id, connection_generation: generation, created_at: at });
          database.prepare("DELETE FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' AND operation_id LIKE 'handover-%'").run(id);
          if (handed.authorize !== undefined && locator !== undefined) insertRow(database, "oauth_operations", { operation_id: `handover-${sha(`${id} ${generation} authorize`).slice(0, 32)}`, connection_id: id, operation_kind: "authorize", provider: handed.authorize.provider, subscription_profile: handed.authorize.subscription_profile, lifecycle_state: "succeeded", grant_locator: locator.account, state_sha256: sha(`handover ${id}`), request_digest: rowSha, expires_at: at, created_at: at, updated_at: at });
        });
        if (held?.locator !== undefined && held.locator !== locator?.account) await credentials.remove({ kind: held.secretKind ?? "api_key", account: held.locator });
      }
      let secret = held?.locator === locator?.account ? held?.secret : undefined;
      if (locator !== undefined && handed.secret !== undefined) {
        const now = await stored(locator);
        if (now !== undefined && secret !== undefined && sha(now) !== secret) lines.push(`Kept the ${String(handed.row.label)} sign-in on this computer, as it was renewed here after your Mac handed it over.`);
        else if (now === undefined || sha(now) !== sha(handed.secret)) await credentials.put(locator, handed.secret);
        if (now === undefined || secret === undefined || sha(now) === secret) secret = sha(handed.secret);
      }
      kept.connections[id] = { kind: handed.kind, label: String(handed.row.label), sha: rowSha, ...(locator === undefined ? {} : { locator: locator.account, secretKind: locator.kind }), ...(secret === undefined ? {} : { secret }) };
    }
    const handedIds = new Set(parts.connections.map((handed) => String(handed.row.connection_id)));
    for (const [id, held] of Object.entries(kept.connections)) {
      if (handedIds.has(id)) continue;
      await dropConnection(id, held, true);
      delete kept.connections[id];
      lines.push(`Removed ${held.label}, as your Mac no longer has it.`);
    }
    rebuildCanaryCandidateProjection(database);
  };

  const takeToolkits = async (parts: HandoverParts, kept: Kept, confirm: ReturnType<typeof confirmed>, lines: string[]): Promise<void> => {
    for (const body of parts.toolkits) {
      const handed = canon(body);
      const current = (await liveKits()).find((kit) => kit.slug === body.slug);
      const before = kept.toolkits[body.slug]?.before ?? (current === undefined ? null : bodyOf(current));
      if (current === undefined || canon(bodyOf(current)) !== handed) {
        if (!await putKit(body, confirm)) { lines.push(`The Toolkit ${body.label} could not be set as on your Mac.`); continue; }
      }
      kept.toolkits[body.slug] = { handed, before };
    }
    for (const [slug, held] of Object.entries(kept.toolkits)) {
      if (parts.toolkits.some((body) => body.slug === slug)) continue;
      await revertKit(slug, held, confirm);
      delete kept.toolkits[slug];
    }
  };

  const takeSettings = (parts: HandoverParts, kept: Kept): void => transaction(database, () => {
    const at = new Date().toISOString();
    for (const [table, { columns, stamp }] of Object.entries(SETTINGS) as [SettingsTable, (typeof SETTINGS)[SettingsTable]][]) {
      const pick = (row: Row): Row => Object.fromEntries(columns.map((column) => [column, row[column] ?? null]));
      const rows = parts.settings[table].map(pick);
      const now = new Set(rows.map((row) => canon(row)));
      for (const row of kept.settings[table] ?? []) if (!now.has(canon(row))) deleteMatching(database, table, row);
      for (const row of rows) insertRow(database, table, { ...row, [stamp]: at }, "INSERT OR REPLACE");
      kept.settings[table] = rows;
    }
  });

  const takeMemory = (parts: HandoverParts, kept: Kept): void => {
    const memorySha = sha(canon(parts.memory));
    if (kept.memory.sha === memorySha) return;
    transaction(database, () => {
      for (const id of kept.memory.ids) database.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
      const ids: number[] = [];
      for (const item of parts.memory) {
        // An item this computer learned itself is not doubled.
        if (database.prepare("SELECT 1 FROM memory_items WHERE text_hash = ? AND project IS ?").get(item.text_hash ?? "", item.project ?? null) !== undefined) continue;
        ids.push(insertRow(database, "memory_items", { text: item.text, priority: item.priority, project: item.project, happened_at: item.happened_at, learned_at: item.learned_at, agent_ids_json: item.agent_ids_json, sources_json: item.sources_json, origin: item.origin, state: "active", text_hash: item.text_hash, topic: item.topic }));
      }
      kept.memory = { sha: memorySha, ids };
    });
  };

  /* Each plan sign in a harness here now holds becomes a model source, as Set up adds it: one per provider, a source already in Connect wins. */
  const takeSignIns = async (kept: Kept, confirm: ReturnType<typeof confirmed>, lines: string[]): Promise<void> => {
    forgetHarnessSignIns();
    const snapshot = await connections.snapshot({ authorityId: "local" });
    const providers = new Set(snapshot.models.map((model) => model.provider));
    for (const item of snapshot.harnessSignIns ?? []) {
      if (!item.ticked || item.expired || providers.has(item.provider)) continue;
      const ready = await connections.prepare({ kind: "add_model", authorityId: "local", provider: item.provider, endpoint: item.endpoint, credential: { kind: "harness_sign_in", source: item.source } }, undefined);
      const done = ready.status === "ready" ? await connections.apply(ready.planId, confirm(ready)) : undefined;
      if (done?.status !== "applied") { lines.push(`The ${item.plan} sign-in from ${item.harness} was not added as a model source: ${whyNot(ready, done)}`); continue; }
      providers.add(item.provider);
      const connectionId = await borrowing(item.source);
      if (connectionId !== undefined) kept.signIns[connectionId] = item.source;
      lines.push(`Added the ${item.plan} sign-in from ${item.harness} as a model source.`);
    }
  };
  /* The model source that borrows this sign in now. A plan is offered once, so there is at most one. */
  const borrowing = async (source: string): Promise<string | undefined> => {
    for (const model of (await connections.snapshot({ authorityId: "local" })).models) {
      if (model.detail?.credentialMethod !== "oauth") continue;
      if ((await credentials.borrowed(credentialLocator(model.connectionId, "oauth_grant", model.generation)).catch(() => undefined))?.source === source) return model.connectionId;
    }
    return undefined;
  };
  /* A model source the handover added goes once its sign in file is gone. One the member added is never in the record. */
  const dropSignIns = async (kept: Kept, confirm: ReturnType<typeof confirmed>, lines: string[]): Promise<void> => {
    const models = (await connections.snapshot({ authorityId: "local" })).models;
    for (const [connectionId, source] of Object.entries(kept.signIns)) {
      const model = models.find((each) => each.connectionId === connectionId);
      if (model !== undefined && harnessSignIn(source) !== undefined) continue;
      if (model !== undefined) {
        const ready = await connections.prepare({ kind: "disconnect", authorityId: "local", connectionId }, undefined);
        const done = ready.status === "ready" ? await connections.apply(ready.planId, confirm(ready)) : undefined;
        if (done?.status !== "applied") { lines.push(`The ${model.label} model source was not removed: ${whyNot(ready, done)}`); continue; }
        lines.push(`Removed the ${model.label} model source, as its sign-in is no longer on this computer.`);
      }
      delete kept.signIns[connectionId];
    }
  };

  const takeHarnesses = async (given: HandoverTake, kept: Kept, confirm: ReturnType<typeof confirmed>, lines: string[]): Promise<string[]> => {
    const missing: string[] = [];
    const kits = await liveKits();
    for (const harness of given.harnesses.filter((item) => item.on === true)) {
      // Looked for on each take, so a program that lands after Connect started is found with no restart.
      if (onPath(harness.cli, process.env.PATH ?? "") === undefined) { missing.push(harness.agentId); lines.push(`${harness.name} is not installed on this computer yet, so it is not on. It turns on once it is.`); continue; }
      const toolkitId = kits.find((kit) => kit.slug === (harness.toolkit ?? "default"))?.toolkitId;
      const attached = await agentAccess.isAttached(harness.agentId);
      const bound = (database.prepare("SELECT toolkit_id FROM attachments WHERE agent_id = ? AND lifecycle_state = 'attached' LIMIT 1").get(harness.agentId) as { toolkit_id: string | null } | undefined)?.toolkit_id ?? undefined;
      if (attached && (toolkitId === undefined || bound === toolkitId)) continue;
      const refused = await turn({ kind: attached ? "repair" : "attach", agentId: harness.agentId, ...(toolkitId === undefined ? {} : { toolkitId }) }, confirm);
      if (refused !== undefined) { lines.push(`${harness.name} did not turn on: ${refused}`); continue; }
      if (!attached && !kept.harnesses.includes(harness.agentId)) kept.harnesses.push(harness.agentId);
      lines.push(`Turned on ${harness.name}, as on your Mac.`);
    }
    for (const agentId of [...kept.harnesses]) {
      if (given.harnesses.some((item) => item.agentId === agentId && item.on === true)) continue;
      const refused = await turn({ kind: "detach", agentId }, confirm);
      if (refused === undefined) { kept.harnesses = kept.harnesses.filter((each) => each !== agentId); lines.push(`Turned off ${given.harnesses.find((item) => item.agentId === agentId)?.name ?? agentId}, as your Mac has it off.`); }
    }
    return missing;
  };

  return {
    take: async (given, confirmationContext) => {
      if (!valid(given)) return { lines: ["Your Mac sent a handover this computer cannot read."], missing: [] };
      const confirm = confirmed(confirmationContext);
      const kept = read();
      const lines: string[] = [];
      try {
        // Connections first, so a Toolkit rule and a tool rule find the connection they name.
        await takeConnections(given.parts, kept, lines);
        await takeToolkits(given.parts, kept, confirm, lines);
        takeSettings(given.parts, kept);
        takeMemory(given.parts, kept);
      } finally { save(kept); projectionChanged(database); }
      await dropSignIns(kept, confirm, lines);
      await takeSignIns(kept, confirm, lines);
      save(kept);
      const missing = await takeHarnesses(given, kept, confirm, lines);
      save(kept);
      lines.push(`Took from your Mac: ${Object.keys(kept.connections).length} connections, ${Object.keys(kept.toolkits).length} Toolkits, ${kept.memory.ids.length} memory items.`);
      return { lines, missing };
    },
    wipe: async (confirmationContext) => {
      const confirm = confirmed(confirmationContext);
      const kept = read();
      for (const agentId of kept.harnesses) await turn({ kind: "detach", agentId }, confirm);
      for (const [slug, held] of Object.entries(kept.toolkits)) await revertKit(slug, held, confirm);
      let keptHere = 0;
      transaction(database, () => {
        for (const [table, rows] of Object.entries(kept.settings) as [SettingsTable, readonly Row[]][]) for (const row of rows) deleteMatching(database, table, row);
        for (const id of kept.memory.ids) database.prepare("DELETE FROM memory_items WHERE id = ?").run(id);
      });
      const lines: string[] = [];
      await dropSignIns(kept, confirm, lines);
      for (const [id, held] of Object.entries(kept.connections)) if (!await dropConnection(id, held, false)) keptHere += 1;
      rmSync(file, { force: true });
      projectionChanged(database);
      return { lines: [...lines, `Removed ${Object.keys(kept.connections).length - keptHere} connections, ${Object.keys(kept.toolkits).length} Toolkits, the rules and ${kept.memory.ids.length} memory items your Mac handed over, and turned its harnesses off.${keptHere === 0 ? "" : ` Kept ${keptHere} sign-ins renewed on this computer.`}`] };
    },
  };
};
