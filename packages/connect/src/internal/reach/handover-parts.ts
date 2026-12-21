/*
 * What the Mac hands its cloud computer beside the sign-ins: its Toolkits, its trust and tool rules,
 * its data connections with each one's secret, and its memory. Read fresh each time, so one digest
 * over all of it changes when any part changes. Secrets travel only inside the sealed handover.
 */
import type { DatabaseSync, SQLOutputValue } from "node:sqlite";
import type { ToolkitCapabilityV1, ToolkitPolicyActionV1, ToolkitRuleV1 } from "../../contracts/types.js";
import type { Toolkits } from "../../toolkits/index.js";
import { cloudConnectionOf } from "../credentials/cloud-lease.js";
import type { BorrowingCredentialStore } from "../credentials/harness-sign-ins.js";
import { harnessReference } from "../credentials/harness-sign-ins.js";
import { isOAuthAccountLabel } from "../credentials/oauth-audience.js";

export type Row = Record<string, SQLOutputValue>;
export interface HandedToolkit { readonly slug: string; readonly label: string; readonly defaultAction: ToolkitPolicyActionV1; readonly capabilities: readonly ToolkitCapabilityV1[]; readonly rules: readonly ToolkitRuleV1[] }
export interface HandedConnection { readonly kind: "tool" | "model"; readonly row: Row; readonly catalogue: readonly Row[]; readonly authorize?: Row; readonly secret?: string }
export interface HandoverParts {
  readonly toolkits: readonly HandedToolkit[];
  readonly settings: Readonly<Record<SettingsTable, readonly Row[]>>;
  readonly connections: readonly HandedConnection[];
  readonly memory: readonly Row[];
}

/** Each settings table, the columns handed over, and the time column the cloud computer stamps itself. */
export const SETTINGS = {
  trust_settings: { columns: ["scope", "key", "origin", "value_json", "note"], stamp: "updated_at", where: "scope = 'home' OR scope LIKE 'connection:%' OR scope IN ('harness:claude-code', 'harness:codex', 'harness:opencode')" },
  tool_scopes: { columns: ["agent_id", "connection_id", "kind", "names_json"], stamp: "used_at", where: "1" },
  tool_input_rules: { columns: ["rule_id", "connection_id", "operation_key", "field", "kind", "value"], stamp: "created_at", where: "1" },
  approval_rules: { columns: ["rule_id", "agent_id", "connection_id", "operation_key"], stamp: "created_at", where: "1" },
} as const;
export type SettingsTable = keyof typeof SETTINGS;

/* Columns that belong to the machine that holds the row: its own locator, plan, revision and times. */
const local = new Set(["credential_locator", "plan_id", "plan_digest", "revision", "created_at", "updated_at", "eligibility_reason", "eligibility_until", "package_id", "package_revision", "trust_grant_digest", "app_artifact_id"]);
const own = (row: Row): Row => Object.fromEntries(Object.entries(row).filter(([column]) => !local.has(column)));
// ponytail: the newest 512 KiB of memory text, so one handover stays under the 1 MiB control body. Page it if a Brain outgrows that.
const memoryBytes = 512 * 1024;

/** The kind of secret a connection row holds: an OAuth grant or a plain key. */
export const secretKind = (row: Row): "oauth_grant" | "api_key" => isOAuthAccountLabel(typeof row.account_label === "string" ? row.account_label : undefined) ? "oauth_grant" : "api_key";

const connectionsOf = async (database: DatabaseSync, credentials: BorrowingCredentialStore): Promise<HandedConnection[]> => {
  // Not handed: a source Connect runs itself, an executable package, a staged or ended row, and a service the team cloud lends.
  const tools = (database.prepare("SELECT * FROM tool_connections WHERE lifecycle_state IN ('connected', 'disabled') AND protocol <> 'executable' AND source NOT LIKE 'connect://%' ORDER BY connection_id").all() as Row[])
    .filter((row) => cloudConnectionOf(typeof row.account_label === "string" ? row.account_label : undefined) === undefined);
  const models = database.prepare("SELECT * FROM model_connections WHERE lifecycle_state IN ('connected', 'disabled') ORDER BY connection_id").all() as Row[];
  const handed = [...tools.map((row) => ({ kind: "tool" as const, row })), ...models.map((row) => ({ kind: "model" as const, row }))];
  return await Promise.all(handed.map(async ({ kind, row }) => {
    const catalogue = (database.prepare(`SELECT * FROM ${kind}_catalogue WHERE connection_id = ? AND connection_generation = ? ORDER BY operation_key`).all(row.connection_id, row.generation) as Row[]).map(own);
    const authorize = database.prepare("SELECT provider, subscription_profile FROM oauth_operations WHERE connection_id = ? AND operation_kind = 'authorize' AND lifecycle_state = 'succeeded' ORDER BY created_at DESC LIMIT 1").get(row.connection_id) as Row | undefined;
    let secret: string | undefined;
    if (row.credential_kind === "api_key" && typeof row.credential_locator === "string") {
      const locator = { kind: secretKind(row), account: row.credential_locator };
      // A sign-in borrowed from a harness goes as the same pointer, never as the harness's token.
      const borrowed = await credentials.borrowed(locator).catch(() => undefined);
      secret = borrowed !== undefined ? harnessReference(borrowed.source) : await credentials.read(locator).catch(() => undefined);
    }
    return { kind, row: own(row), catalogue, ...(authorize === undefined ? {} : { authorize }), ...(secret === undefined ? {} : { secret }) };
  }));
};

const memoryOf = (database: DatabaseSync): Row[] => {
  const rows = database.prepare("SELECT id, text, priority, project, happened_at, learned_at, agent_ids_json, sources_json, origin, text_hash, topic FROM memory_items WHERE state = 'active' ORDER BY learned_at DESC, id DESC").all() as Row[];
  let bytes = 0;
  return rows.filter((row) => (bytes += String(row.text).length) <= memoryBytes).reverse();
};

export const buildParts = async (database: DatabaseSync, credentials: BorrowingCredentialStore, toolkits: Toolkits): Promise<HandoverParts> => ({
  toolkits: (await toolkits.snapshot({})).toolkits.map((kit) => ({ slug: kit.slug, label: kit.label, defaultAction: kit.defaultAction, capabilities: kit.capabilities, rules: kit.rules })),
  settings: Object.fromEntries(Object.entries(SETTINGS).map(([table, { columns, where }]) => [table, database.prepare(`SELECT ${columns.join(", ")} FROM ${table} WHERE ${where} ORDER BY ${columns.slice(0, 2).join(", ")}`).all() as Row[]])) as unknown as HandoverParts["settings"],
  connections: await connectionsOf(database, credentials),
  memory: memoryOf(database),
});

/** The plain words for Activity: what went, with no secret and no memory text. */
export const partsNote = (parts: HandoverParts): string => {
  const services = parts.connections.map((connection) => String(connection.row.label));
  return [services.length === 0 ? "no connections" : `the connections ${services.join(", ")}`, `${parts.toolkits.length} Toolkits`, `${parts.memory.length} memory items`].join(", ");
};
