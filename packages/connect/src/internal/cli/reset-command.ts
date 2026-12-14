import { existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { agentDisplayName } from "../agents/agent-adapter.js";
import { shownPath } from "../agents/adapters/owned-file.js";
import { isExternalMcpAttachment } from "../agents/external-mcp-client.js";
import { liveAttachments } from "../persistence/attachment-store.js";
import { acquireOwnerLock, type OwnerLock } from "../lifecycle/owner-lock.js";
import { assertOwnedDataDirectory, checkPendingReset, checkReset, pendingResetPath } from "../lifecycle/data-directory.js";
import { checkDatabaseFiles, databasePath, dataDirectory, isConnectDatabase } from "../persistence/owner-database.js";
import { readDatabase } from "../persistence/database-access.js";
import { serviceCommand } from "../lifecycle/connect-environment.js";

/**
 * What a reset moves aside: the database and the folders it points into.
 * The installed runtime, the port, the logs, updates and the locks stay, so
 * Connect starts again as it was installed. Keychain items stay too, because
 * only the backup names them; moving the backup back makes them work again.
 */
const productData = (data: string): readonly string[] => {
  const database = databasePath();
  return [database, `${database}-wal`, `${database}-shm`, `${database}-journal`, ...["agents", "artifacts", "room-wake", "tool-data"].map((name) => join(data, name))].filter((path) => existsSync(path));
};

/**
 * The harness files that send a harness to this Connect, and what becomes of them.
 * The next start finds Connect's lines in them with no record behind them and takes them out.
 */
const harnessLines = (): string => {
  try {
    const rows = readDatabase(databasePath(), liveAttachments);
    const files = rows.flatMap((row) => { const name = agentDisplayName(row.agentId); return name === undefined ? [] : [`  ${name}: ${shownPath(row.configPath)}`]; });
    return [
      ...files.length === 0 ? [] : ["These harnesses use Connect now:", ...files, "When Connect starts again it takes its lines out of these files and keeps a copy of each. Attach them again on Home."],
      ...rows.some(isExternalMcpAttachment) ? ["Other apps that hold a key from Connect lose it and need a new one."] : [],
    ].map((line) => `${line}\n`).join("");
  } catch { return ""; }
};

/** Moves this computer's Connect data into a dated backup folder. Connect must be stopped first. */
export const runResetCommand = (args: readonly string[]): number => {
  if (args.some((arg) => arg !== "--apply")) { console.error("Usage: enclavis-connect reset [--apply]"); return 2; }
  const data = dataDirectory();
  if (!existsSync(databasePath())) {
    if (existsSync(data)) checkPendingReset();
    console.error("Connect has no saved data here. Nothing to reset."); return 1;
  }
  assertOwnedDataDirectory();
  checkReset();
  // The data directory marker alone cannot authorize moving a configured database elsewhere.
  const identity = checkDatabaseFiles(databasePath());
  if (!identity || !isConnectDatabase(databasePath())) throw new Error("Connect could not verify this database. Preserve it and check the configured path before resetting data.");
  if (!args.includes("--apply")) {
    const harnesses = harnessLines();
    const moving = productData(data);
    process.stdout.write(`A reset moves your connections, harnesses, history, sign in and files into a backup folder in ${data}/backups.\n${moving.map((path) => `  ${basename(path)}`).join("\n")}\n${harnesses}Nothing was moved. Stop Connect, then run enclavis-connect reset --apply.\n`);
    return 0;
  }
  let lock: OwnerLock;
  try { lock = acquireOwnerLock(data); }
  catch { console.error(`Connect is running. Stop it with ${serviceCommand("stop")}, then run this again.`); return 1; }
  try {
    const root = join(data, "backups");
    if (!lstatSync(root, { throwIfNoEntry: false })) mkdirSync(root, { mode: 0o700 });
    const folder = lstatSync(root);
    if (!folder.isDirectory() || folder.dev !== lstatSync(data).dev || process.platform !== "win32" && (folder.uid !== process.getuid?.() || (folder.mode & 0o022) !== 0)) throw new Error("Check the Connect backup folder before resetting data.");
    // Opening the database can create or retire sidecars. List them only after the read, under both leases.
    if (checkDatabaseFiles(databasePath()) !== identity) throw new Error("The Connect database changed before reset.");
    const harnesses = harnessLines();
    const moving = productData(data);
    if (checkDatabaseFiles(databasePath()) !== identity || new Set(moving.map(path => basename(path).toLowerCase())).size !== moving.length || moving.some(path => lstatSync(path).dev !== folder.dev)) throw new Error("Connect cannot safely move these files into one backup folder.");
    const backup = mkdtempSync(join(root, new Date().toISOString().replace(/[-:]/g, "").replace(/\.\d+/, "") + "-"));
    // A crash between renames must not let the next login create an empty replacement database.
    writeFileSync(pendingResetPath(), JSON.stringify({ backup: basename(backup), files: moving.map(path => basename(path)) }), { flag: "wx", mode: 0o600, flush: true });
    for (const path of moving) renameSync(path, join(backup, basename(path)));
    unlinkSync(pendingResetPath());
    process.stdout.write(`Moved your Connect data to ${backup}\n${harnesses}Start Connect to begin again. To go back, stop Connect and move these files back.\n`);
    return 0;
  } finally { lock.release(); }
};
