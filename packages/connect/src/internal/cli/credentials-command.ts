import { existsSync } from "node:fs";
import type { SQLOutputValue } from "node:sqlite";
import { accountSessionLocator } from "../adapters/enclavis/account-session.js";
import { DEFAULT_ENCLAVIS_DEPLOYMENT, normalizeEnclavisDeployment } from "../adapters/enclavis/deployment.js";
import { attachmentCredentialLocator } from "../agents/attachment-credentials.js";
import { controlSocketPath, readHealth } from "../control/control-client.js";
import { credentialChunkVersion, credentialLocator, credentialServiceName, listCredentialAccounts, removeCredentialAccount } from "../credentials/os-credential-store.js";
import { readDatabase } from "../persistence/database-access.js";
import { databasePath } from "../persistence/owner-database.js";
import { connectEnvironment, serviceCommand } from "../lifecycle/connect-environment.js";

type Row = Record<string, SQLOutputValue>;
const baseName = /^[a-f0-9]{64}$/;
const chunkName = /^([a-f0-9]{64})\.([a-f0-9]{24})\.(0|[1-9][0-9]{0,2})$/;
const text = (value: SQLOutputValue | undefined): string | undefined => typeof value === "string" ? value : undefined;
const whole = (value: SQLOutputValue | undefined): number | undefined => typeof value === "number" && Number.isSafeInteger(value) ? value : typeof value === "bigint" ? Number(value) : undefined;

/**
 * Every locator this installation can read. Required ones belong to a
 * connection that is not disconnected, so their absence means this database
 * and this keychain do not belong together.
 */
const referencedLocators = (path: string): { readonly kept: ReadonlySet<string>; readonly required: ReadonlySet<string> } => readDatabase(path, (db) => {
  const kept = new Set<string>();
  const required = new Set<string>();
  const tables = new Set(db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'").all().map((row) => String(row.name)));
  const all = (table: string): Row[] => tables.has(table) ? db.prepare(`SELECT * FROM "${table}"`).all() : [];
  for (const table of tables) {
    const columns = db.prepare(`SELECT name FROM pragma_table_info(?)`).all(table).map((row) => String(row.name)).filter((name) => name.endsWith("locator"));
    for (const column of columns) for (const row of db.prepare(`SELECT "${column}" AS value FROM "${table}"`).all()) {
      const value = text(row.value);
      if (value !== undefined && baseName.test(value)) kept.add(value);
    }
  }
  for (const table of ["model_connections", "tool_connections"]) for (const row of all(table)) {
    const connectionId = text(row.connection_id);
    const generation = whole(row.generation);
    if (connectionId === undefined || generation === undefined) continue;
    for (const kind of ["api_key", "oauth_grant", "onepassword_service"] as const) kept.add(credentialLocator(connectionId, kind, generation).account);
    const locator = text(row.credential_locator);
    if (locator !== undefined && baseName.test(locator) && row.lifecycle_state !== "disconnected") required.add(locator);
  }
  // A released row names a secret its detach could not delete. Only a row a staged attempt may still reinstate keeps it.
  const attachments = all("attachments");
  const reinstatable = new Set(attachments.filter((row) => row.lifecycle_state === "staging").map((row) => text(row.predecessor_attachment_id)));
  for (const row of attachments) {
    const attachmentId = text(row.attachment_id);
    const generation = whole(row.generation);
    if (attachmentId === undefined || generation === undefined || (row.lifecycle_state === "detached" && !reinstatable.has(attachmentId))) continue;
    kept.add(attachmentCredentialLocator(attachmentId, generation).account);
  }
  for (const row of all("oauth_operations")) {
    const operationId = text(row.operation_id);
    if (operationId === undefined) continue;
    kept.add(credentialLocator(operationId, "oauth_operation", 1).account);
    kept.add(credentialLocator(operationId, "oauth_grant", 1).account);
  }
  const deployments = new Set([DEFAULT_ENCLAVIS_DEPLOYMENT]);
  try { deployments.add(normalizeEnclavisDeployment(process.env.ENCLAVIS_CONNECT_DEPLOYMENT?.trim() || DEFAULT_ENCLAVIS_DEPLOYMENT)); } catch {}
  for (const row of all("connect_installation")) {
    const identity = text(row.installation_identity);
    if (identity !== undefined) for (const deployment of deployments) kept.add(accountSessionLocator(identity, deployment).account);
  }
  return { kept, required };
});

interface Survey { readonly total: number; readonly inUse: number; readonly unused: readonly string[]; readonly unknown: number; readonly missing: number; readonly required: number }

const survey = async (path: string): Promise<Survey> => {
  const { kept, required } = referencedLocators(path);
  const accounts = await listCredentialAccounts();
  const present = new Set(accounts);
  const unused: string[] = [];
  let inUse = 0;
  let unknown = 0;
  const versions = new Map<string, Awaited<ReturnType<typeof credentialChunkVersion>>>();
  for (const account of accounts) {
    const chunk = chunkName.exec(account);
    if (baseName.test(account)) { if (kept.has(account)) inUse += 1; else unused.push(account); continue; }
    if (chunk === null) { unknown += 1; continue; }
    const [, base, version, index] = chunk;
    if (!kept.has(base) || !present.has(base)) { unused.push(account); continue; }
    if (!versions.has(base)) versions.set(base, await credentialChunkVersion(base));
    const current = versions.get(base);
    // A base whose value is not a chunk list keeps its parts; only a known, different list proves them stale.
    if (current === undefined || (current.version === version && Number(index) < current.count)) inUse += 1;
    else unused.push(account);
  }
  return { total: accounts.length, inUse, unused: unused.sort(), unknown, missing: [...required].filter((locator) => !present.has(locator)).length, required: required.size };
};

const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

/** Lists, and with --apply removes, keychain items under Connect's service that nothing in this installation reads. */
export const runCredentialsCommand = async (args: readonly string[]): Promise<number> => {
  if (args[0] !== "prune" || args.slice(1).some((arg) => arg !== "--apply")) { console.error("Usage: enclavis-connect credentials prune [--apply]"); return 2; }
  if (connectEnvironment.noMacDesktop()) { console.error("Connect keeps secrets in its sealed file here, not in a keychain, so there is nothing to prune."); return 1; }
  const apply = args.includes("--apply");
  const path = databasePath();
  if (!existsSync(path)) { console.error("Connect has no saved data here, so it cannot tell which keychain items are in use."); return 1; }
  if (apply && await readHealth(controlSocketPath()) !== undefined) { console.error(`Connect is running. Stop it with ${serviceCommand("stop")}, then run this again.`); return 1; }
  const found = await survey(path);
  const lines = [
    `Keychain service ${credentialServiceName()} holds ${plural(found.total, "item", "items")}.`,
    `In use: ${found.inUse}.`,
    `Not used by any connection, harness or sign in: ${found.unused.length}.`,
    ...found.unused.map((account) => `  ${account}`),
  ];
  if (found.unknown > 0) lines.push(`Kept because Connect does not write names like these: ${found.unknown}.`);
  if (found.missing > 0) lines.push(`Missing: ${plural(found.missing, "credential a connection uses is", "credentials connections use are")} not in the keychain.`);
  process.stdout.write(`${lines.join("\n")}\n`);
  if (!apply) {
    if (found.unused.length > 0) process.stdout.write("Nothing was removed. Stop Connect, then run enclavis-connect credentials prune --apply to remove these items.\n");
    return 0;
  }
  if (found.required === 0) { console.error("No connection in this installation stores a credential, so Connect cannot prove these items belong to it. Nothing was removed."); return 1; }
  if (found.missing > 0) { console.error("Some credentials that connections use are missing, so this keychain may belong to another installation. Nothing was removed."); return 1; }
  for (const account of found.unused) await removeCredentialAccount(account);
  const left = new Set(await listCredentialAccounts());
  const remaining = found.unused.filter((account) => left.has(account)).length;
  process.stdout.write(`Removed ${plural(found.unused.length - remaining, "item", "items")}. ${left.size} left.\n`);
  return remaining === 0 ? 0 : 1;
};
