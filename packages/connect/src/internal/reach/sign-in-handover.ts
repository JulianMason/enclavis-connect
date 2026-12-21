/*
 * The owner's cloud computer holds what the owner's Mac holds. The Mac hands it the sign ins of the
 * harnesses that are on in Connect, as the harness files hold them, with its Toolkits, rules, data
 * connections and memory, over the sealed link only. The computer writes each sign in under its own
 * HOME, keeps a file its own harness changed since, and gives the rest to its own Connect to take.
 * No sign in or secret is logged or shown in Activity, on either end.
 */
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Toolkits } from "../../toolkits/index.js";
import { onPath } from "../agents/adapters/agent-binary.js";
import { controlSocketPath, requestControl } from "../control/control-client.js";
import { isCloudComputer } from "../control/reach-commands.js";
import { harnessSignInText, type BorrowingCredentialStore } from "../credentials/harness-sign-ins.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { buildParts, partsNote, type HandoverParts } from "./handover-parts.js";
import { askMac, devicePass } from "./remote-side.js";

const readText = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

/* Each harness, the command that runs it, and where its sign in sits under HOME on the cloud computer. */
const HARNESSES = [
  { agentId: "claude-code", name: "Claude Code", cli: "claude", path: ".claude/.credentials.json", read: () => harnessSignInText("claude") },
  { agentId: "codex", name: "Codex", cli: "codex", path: ".codex/auth.json", read: () => harnessSignInText("codex") },
  { agentId: "opencode", name: "OpenCode", cli: "opencode", path: ".local/share/opencode/auth.json", read: async () => readText(join(process.env.XDG_DATA_HOME?.trim() || join(homedir(), ".local", "share"), "opencode", "auth.json")) },
] as const;
const fileBytes = 256 * 1024;

/** What the Mac hands its cloud computer. One digest over all of it changes when any part changes. */
export interface HandoverV1 {
  readonly schema: "HandoverV1";
  readonly digest: string;
  readonly harnesses: readonly { readonly agentId: string; readonly name: string; readonly cli: string; readonly on: boolean; readonly toolkit?: string }[];
  readonly files: readonly { readonly agentId: string; readonly path: string; readonly content: string }[];
  readonly parts: HandoverParts;
}

const sha = (text: string): string => createHash("sha256").update(text).digest("hex");
const words = (names: readonly string[]): string => names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
const refused = JSON.stringify({ error: { message: "Only a cloud computer paired with this Mac gets its sign-ins.", code: "handover_refused" } });

/* A harness is on when Connect has it attached and its program is still there. It goes with its Toolkit. */
const build = async (database: DatabaseSync, credentials: BorrowingCredentialStore, toolkits: Toolkits): Promise<HandoverV1> => {
  const attached = new Map((database.prepare("SELECT agent_id, binary_path, toolkit_id FROM attachments WHERE lifecycle_state = 'attached' GROUP BY agent_id").all() as { agent_id: string; binary_path: string; toolkit_id: string }[])
    .filter((row) => existsSync(row.binary_path)).map((row) => [row.agent_id, row.toolkit_id]));
  const on = new Set(attached.keys());
  const kits = (await toolkits.snapshot({})).toolkits;
  const harnesses = HARNESSES.map((harness) => {
    const toolkit = kits.find((kit) => kit.toolkitId === attached.get(harness.agentId))?.slug;
    return { agentId: harness.agentId, name: harness.name, cli: harness.cli, on: on.has(harness.agentId), ...(toolkit === undefined ? {} : { toolkit }) };
  });
  const files = (await Promise.all(HARNESSES.filter((harness) => on.has(harness.agentId)).map(async (harness) => {
    const content = await harness.read();
    return content === undefined || content.length > fileBytes ? [] : [{ agentId: harness.agentId, path: harness.path, content }];
  }))).flat();
  const parts = await buildParts(database, credentials, toolkits);
  return { schema: "HandoverV1", digest: sha(JSON.stringify({ harnesses, files, parts })), harnesses, files, parts };
};

/** The Mac end. A device that is not a live cloud computer is refused before anything is read. */
export const createHandover = (database: DatabaseSync, credentials: BorrowingCredentialStore, toolkits: Toolkits) => ({
  digest: async (deviceId: string): Promise<string | undefined> => isCloudComputer(database, deviceId) ? (await build(database, credentials, toolkits)).digest : undefined,
  answer: async (deviceId: string): Promise<{ readonly status: number; readonly body: string }> => {
    if (!isCloudComputer(database, deviceId)) return { status: 403, body: refused };
    const handover = await build(database, credentials, toolkits);
    const name = (database.prepare("SELECT name FROM paired_devices WHERE device_id = ?").get(deviceId) as { name: string }).name.slice(0, 200);
    const sent = handover.files.map((file) => HARNESSES.find((harness) => harness.agentId === file.agentId)!.name);
    database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('device', 'sign_in_handover', ?, 'person', ?, ?)")
      .run(JSON.stringify(deviceId), `${sent.length === 0 ? "Sent no sign-ins" : `Sent your sign-ins for ${words(sent)}`}, ${partsNote(handover.parts)} to ${name}`.slice(0, 300), new Date().toISOString());
    projectionChanged(database);
    return { status: 200, body: JSON.stringify(handover) };
  },
});

interface Held { readonly digest?: string; readonly on: readonly string[]; readonly written: Record<string, string> }
const heldFile = (dataDirectory: string): string => join(dataDirectory, "handover.json");
/** What the last handover turned on, and the digest of each file it wrote. No sign in is kept here. */
export const heldHandover = (dataDirectory: string): Held => { try { const held = JSON.parse(readFileSync(heldFile(dataDirectory), "utf8")) as Held; return { on: held.on ?? [], written: held.written ?? {}, ...(held.digest === undefined ? {} : { digest: held.digest }) }; } catch { return { on: [], written: {} }; } };

/* A temp file in the same folder, then a rename, so a harness never reads half a sign in. */
const writeAtomic = (target: string, content: string): void => {
  mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
  chmodSync(dirname(target), 0o700);
  const temporary = `${target}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(temporary, content, { mode: 0o600, flag: "wx" });
  renameSync(temporary, target);
};

/** What one take left: the digest it took, and the harnesses whose program is not on this computer yet. */
export interface Taken { readonly digest: string; readonly missing: readonly string[]; readonly retry: boolean }

/** The cloud computer end. Writes, keeps or removes each harness's sign in, then hands the rest to this computer's Connect. */
export const takeHandover = async (dataDirectory: string, body: string, log: (text: string) => void): Promise<Taken | undefined> => {
  let given: HandoverV1;
  try { given = JSON.parse(body) as HandoverV1; } catch { log("Your Mac sent a handover this computer cannot read."); return undefined; }
  if (given?.schema !== "HandoverV1" || !Array.isArray(given.harnesses) || !Array.isArray(given.files) || typeof given.digest !== "string" || typeof given.parts !== "object" || given.parts === null) { log("Your Mac sent a handover this computer cannot read."); return undefined; }
  const home = process.env.HOME?.trim();
  if (!home) { log("This computer has no HOME, so no sign-in was written."); return undefined; }
  const held = heldHandover(dataDirectory);
  const written = { ...held.written };
  const wrote: string[] = [];
  const on = HARNESSES.filter((harness) => given.harnesses.some((item) => item.agentId === harness.agentId && item.on === true));
  for (const harness of HARNESSES) {
    const target = join(home, harness.path);
    // The path comes from this list, never from the Mac, so a handover writes only these three files.
    const file = on.includes(harness) ? given.files.find((item) => item.agentId === harness.agentId && item.path === harness.path && typeof item.content === "string") : undefined;
    const last = written[harness.path];
    if (file === undefined) {
      if (last !== undefined) { rmSync(target, { force: true }); delete written[harness.path]; log(`Removed the ${harness.name} sign-in, as your Mac no longer hands it over.`); }
      continue;
    }
    // Looked for on each take, so a program installed after Connect started gets its sign-in on the next one.
    if (onPath(harness.cli, process.env.PATH ?? "") === undefined) continue;
    const now = readText(target);
    const fresh = sha(file.content);
    if (now !== undefined && sha(now) === fresh) { written[harness.path] = fresh; continue; }
    // A file this computer's own harness renewed since the last handover is newer than the Mac's copy.
    if (now !== undefined && sha(now) !== last) { log(`Kept the ${harness.name} sign-in on this computer, as it changed here after your Mac handed it over.`); continue; }
    writeAtomic(target, file.content);
    written[harness.path] = fresh;
    wrote.push(harness.name);
  }
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  writeFileSync(heldFile(dataDirectory), `${JSON.stringify({ digest: given.digest, on: on.map((harness) => harness.agentId), written })}\n`, { mode: 0o600 });
  if (wrote.length > 0) log(`Wrote your sign-ins for ${words(wrote)} from your Mac.`);
  log(`Harnesses on from your Mac: ${on.length === 0 ? "none" : words(on.map((harness) => harness.name))}.`);
  // This computer's own Connect takes the Toolkits, rules, connections and memory, and turns the harnesses on.
  const harnesses = given.harnesses.map((item) => ({ ...item, cli: HARNESSES.find((harness) => harness.agentId === item.agentId)?.cli ?? "" }));
  try {
    const taken = await requestControl("devices.handover_take", "commit", { handover: { parts: given.parts, harnesses } }, controlSocketPath(), 600_000, true) as { lines?: string[]; missing?: string[] };
    for (const line of taken.lines ?? []) log(line);
    return { digest: given.digest, missing: taken.missing ?? [], retry: false };
  } catch (error) {
    log(`Connect on this computer did not take the rest of the handover yet. ${error instanceof Error ? error.message : ""}`.trim());
    return { digest: given.digest, missing: [], retry: true };
  }
};

/** Asks the Mac for the handover through this device's own loopback address, and takes it. */
const askHandover = async (dataDirectory: string, port: number, log: (text: string) => void): Promise<string | undefined> => {
  const pass = devicePass(dataDirectory);
  if (pass === undefined) { log("This device is not paired."); return undefined; }
  const answer = await askMac(port, pass, "/device/handover", "").catch(() => ({ status: 0, body: "" }));
  if (answer.status === 200) return answer.body;
  let said: string | undefined;
  try { said = (JSON.parse(answer.body) as { error?: { message?: string } }).error?.message; } catch { said = undefined; }
  log(`Your Mac did not hand over sign-ins. ${said ?? "It could not be reached."}`);
  return undefined;
};
export const pullHandover = async (dataDirectory: string, port: number, log: (text: string) => void): Promise<Taken | undefined> => {
  const body = await askHandover(dataDirectory, port, log);
  return body === undefined ? undefined : await takeHandover(dataDirectory, body, log);
};

/**
 * Pulls again each time the Mac says its copy is not the one this run took last. While a harness's
 * program is missing, it takes the same copy again once the program is there, with no new pull.
 */
export const followHandover = (dataDirectory: string, log: (text: string) => void): (digest: string, port: number) => void => {
  let taken: string | undefined;
  let kept: { readonly body: string; readonly taken: Taken } | undefined;
  let busy = false;
  const due = (): boolean => kept !== undefined && (kept.taken.retry || kept.taken.missing.some((agentId) => {
    const cli = HARNESSES.find((harness) => harness.agentId === agentId)?.cli;
    return cli !== undefined && onPath(cli, process.env.PATH ?? "") !== undefined;
  }));
  return (digest, port) => {
    if (busy || digest === taken && !due()) return;
    busy = true;
    void (async () => {
      const body = digest === taken && kept !== undefined ? kept.body : await askHandover(dataDirectory, port, log);
      const took = body === undefined ? undefined : await takeHandover(dataDirectory, body, log);
      if (took === undefined) return;
      taken = took.digest;
      kept = took.retry || took.missing.length > 0 ? { body: body!, taken: took } : undefined;
    })().finally(() => { busy = false; });
  };
};

/**
 * The owner's Mac removed this computer. Each sign-in, connection secret, Toolkit and rule it handed
 * over goes, unless this computer renewed it since, and the harnesses it turned on are turned off.
 */
export const wipeHandover = async (dataDirectory: string, log: (text: string) => void): Promise<void> => {
  const held = heldHandover(dataDirectory);
  const home = process.env.HOME?.trim();
  let removed = 0;
  let renewed = 0;
  for (const harness of HARNESSES) {
    const last = held.written[harness.path];
    if (last === undefined || !home) continue;
    const target = join(home, harness.path);
    const now = readText(target);
    if (now !== undefined && sha(now) !== last) { renewed += 1; continue; }
    rmSync(target, { force: true });
    removed += 1;
  }
  rmSync(heldFile(dataDirectory), { force: true });
  const rest = await requestControl("devices.handover_wipe", "commit", {}, controlSocketPath(), 600_000, true).then((answer) => (answer as { lines?: string[] }).lines ?? [], (error: unknown) => [`Connect on this computer could not remove the rest. ${error instanceof Error ? error.message : ""}`.trim()]);
  log(`Your Mac removed this computer, so the ${removed} sign-ins it handed over are deleted${renewed === 0 ? "" : `, and ${renewed} renewed here are kept`}. ${rest.join(" ")}`.trim());
};
