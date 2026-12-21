/*
 * The phone wire: the one harness neutral API a paired phone speaks, OpenCode's 2.x /api shape. Each
 * harness has a driver that reads and drives its own sessions; a session's id names its harness. The
 * routes the phone app does not need answer empty. A yes needs the phone's passkey when the window would
 * ask Touch ID or the owner's press for it.
 * See docs/design/phone-remote.md.
 */
import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { realpath, stat } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { insideProject } from "../persistence/project-store.js";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { PhonePresence } from "./phone-presence.js";
import { recordPhoneAction, type PhoneActionV1 } from "../persistence/phone-action-store.js";
import { createPromptGuard } from "../persistence/phone-prompt-store.js";

export type WireItem = Record<string, unknown>;
type EventStamp = { readonly id: string; readonly created: number };
export type PhoneEmit = (type: string, data: WireItem, directory: string, stamp?: EventStamp) => void;
export interface PhoneReply { head(status: number, contentType: string): void; body(chunk: Buffer): void; end(): void; reset(): void }
export interface PhoneChoice { readonly agent?: string; readonly model?: { readonly id: string; readonly providerID: string } }
export type PhoneFile = { readonly url: string; readonly name: string } & (
  { readonly path: string; readonly mime?: never } | { readonly path?: never; readonly mime: string }
);
export interface PhoneCatalog { readonly models: WireItem[]; readonly model: WireItem | null; readonly providers: WireItem[]; readonly agents: WireItem[] }
type Located = { readonly directory: string; readonly item: WireItem }[];
export type Answer = readonly [status: number, value?: unknown];
interface MessagePage { data: WireItem[]; cursor: { previous?: string; next?: string } }
interface MessageRead { limit: number; from: number; ascending: boolean; native: boolean; cursor: string; type: string | null }
export const historyBytes = 6 * 1024 * 1024;
export const oversizedMessage = (): PhoneRefusal => new PhoneRefusal(400, "phone_message_too_large", "One message is too large to open on this phone. Open it on your Mac.");

/** A request the phone wire answers with a plain refusal. */
export class PhoneRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** One harness's sessions in 2.x shapes. Messages come newest first. */
export interface PhoneDriver {
  readonly harness: string;
  owns(sessionId: string): boolean;
  projects(signal: AbortSignal, purpose?: "display"): Promise<WireItem[]>;
  sessions(signal: AbortSignal): Promise<WireItem[]>;
  active(signal: AbortSignal): Promise<string[]>;
  session(sessionId: string, signal: AbortSignal): Promise<WireItem>;
  view?(sessionId: string, idle: number, signal: AbortSignal): Promise<void>;
  /** Native pagers answer directly. Other drivers give the wire their newest-first list. */
  messages(sessionId: string, signal: AbortSignal, need: MessageRead | { messageID: string }): Promise<WireItem[] | MessagePage>;
  create(sessionId: string, directory: string, choice: PhoneChoice, signal: AbortSignal): Promise<WireItem>;
  /** Resolve both wire names before admission. Dispatch to the same native session we claimed. */
  promptSession?(sessionId: string, signal: AbortSignal): Promise<{ canonical: string; alias?: string }>;
  prompt(sessionId: string, messageId: string, text: string, choice: PhoneChoice, files: readonly PhoneFile[], signal: AbortSignal): Promise<void>;
  /** Renames or archives a session. A driver without it leaves that to the harness on the Mac. */
  update?(sessionId: string, change: { readonly title?: string; readonly archived?: boolean }, signal: AbortSignal): Promise<void>;
  interrupt(sessionId: string, signal: AbortSignal): Promise<void>;
  busy(sessionId: string, signal: AbortSignal): Promise<boolean>;
  /** Takes the session back to before a message, or undoes that when no message is named. */
  revert(sessionId: string, messageId: string | undefined, signal: AbortSignal): Promise<void>;
  diff(sessionId: string, signal: AbortSignal): Promise<WireItem[]>;
  permissions(signal: AbortSignal, session?: string): Promise<Located>;
  reply(sessionId: string, requestId: string, decision: string, message: string | undefined, signal: AbortSignal): Promise<void>;
  forms(signal: AbortSignal, session?: string): Promise<Located>;
  answer(sessionId: string, formId: string, answer: WireItem | undefined, signal: AbortSignal): Promise<void>;
  catalog(directory: string, signal: AbortSignal): Promise<PhoneCatalog>;
  /** Project files and folders whose path matches the words, best first, paths relative to the folder. */
  find?(directory: string, query: string, type: "file" | undefined, limit: number, signal: AbortSignal): Promise<WireItem[]>;
  /** A driver that holds asks for another harness's sessions answers them, known by request id. */
  holds?(requestId: string): boolean;
  /** A driver whose replies take the owner's passkey through Connect's own control path answers a reply whole, the passkey answer included. */
  decide?(deviceId: string, sessionId: string, requestId: string, decision: string, presence: string | undefined, signal: AbortSignal): Promise<Answer>;
  /** Follows the harness's live events until the signal stops it or the stream ends. */
  events(emit: PhoneEmit, signal: AbortSignal): Promise<void>;
}

export interface PhoneWire {
  /** One /api request from a paired phone. Gives back a stop for a request still answering. */
  request(deviceId: string, method: string, target: URL, body: Buffer, reply: PhoneReply, presence?: string): () => void;
  close(): void;
}

export interface PhoneWireOptions { readonly database: DatabaseSync; readonly presence: PhonePresence; readonly drivers: readonly PhoneDriver[] }

interface Asked { readonly action: PhoneActionV1; readonly deviceId: string; readonly params: string[]; readonly query: URLSearchParams; readonly input: WireItem; readonly signal: AbortSignal; readonly presence?: string }
interface Route { readonly method: string; readonly path: RegExp; readonly name: string; handle(asked: Asked): Promise<Answer> }

const base62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
let lastTime = 0;
let counter = 0;
/** An id that sorts by time, as OpenCode makes them, so the phone orders ours among the harness's own. */
const ascendingId = (kind: string): string => {
  const now = Date.now();
  if (now !== lastTime) { lastTime = now; counter = 0; }
  counter += 1;
  const time = ((BigInt(now) * 0x1000n + BigInt(counter)) & 0xffffffffffffn).toString(16).padStart(12, "0");
  return `${kind}_${time}${[...randomBytes(14)].map((byte) => base62[byte % 62]).join("")}`;
};
const text = (value: unknown, maximum: number): value is string => typeof value === "string" && value.length >= 1 && value.length <= maximum;
const record = (value: unknown): value is WireItem => typeof value === "object" && value !== null && !Array.isArray(value);
const bad = (message: string): PhoneRefusal => new PhoneRefusal(400, "phone_bad_request", message);
const updated = (item: WireItem): number => Number((item.time as WireItem | undefined)?.updated ?? 0);
const sessionPath = (rest = ""): RegExp => new RegExp(`^/api/session/([^/]+)${rest}$`);
/** How long a list the phone needs at once waits on one harness. */
const harnessListMs = 1_200;
/**
 * How long any other phone read waits on one harness. OpenCode's first start in a new home installs
 * its plugin package, then answers nothing for about a minute; the phone must not wait on that.
 */
const harnessReadMs = 10_000;
/** Connect's own drivers answer from Connect's own state, so a list never leaves them out. */
const connectOwn = new Set(["waiting", "program"]);

/** A harness's answer within its bound. Once the bound passes its signal stops and the answer is a failure, even from a harness that does not heed the signal. */
export const withinBound = <T>(signal: AbortSignal, ask: (signal: AbortSignal) => Promise<T>, ms = harnessListMs): Promise<T> =>
  untilStopped(AbortSignal.any([signal, AbortSignal.timeout(ms)]), ask);

const untilStopped = <T>(signal: AbortSignal, ask: (signal: AbortSignal) => Promise<T>): Promise<T> => {
  return new Promise<T>((resolve, reject) => {
    signal.throwIfAborted();
    const stopped = (): void => reject(signal.reason);
    signal.addEventListener("abort", stopped, { once: true });
    const cleanup = (): void => signal.removeEventListener("abort", stopped);
    try { ask(signal).then(resolve, reject).finally(cleanup); }
    catch (error) { cleanup(); reject(error); }
  });
};

// Share an in-flight native list only while it has readers. A quick inbox timeout
// must neither cancel a full list nor leave a stale snapshot for the next read.
export const shareInventory = <T>(read: (signal: AbortSignal) => Promise<T>, idle?: () => void) => {
  let pending: { controller: AbortController; value: Promise<T>; readers: number } | undefined;
  const clear = (controller: AbortController): void => {
    if (pending?.controller !== controller) return;
    pending = undefined;
    idle?.();
  };
  return async (signal: AbortSignal): Promise<T> => {
    signal.throwIfAborted();
    if (!pending) {
      const controller = new AbortController();
      const value = read(controller.signal).finally(() => clear(controller));
      pending = { controller, value, readers: 0 };
    }
    const active = pending;
    active.readers++;
    try {
      const result = await untilStopped(signal, () => active.value);
      signal.throwIfAborted();
      return result;
    } finally {
      if (--active.readers === 0 && pending === active) {
        clear(active.controller);
        active.controller.abort();
      }
    }
  };
};

// Share the four checkout slots across phones and overlapping reconnects. Hand a released
// slot directly to the next reader so a long list cannot monopolize every slot.
const folderWaiters = new Set<() => void>();
let folderSlots = 4;
const takeFolder = (signal: AbortSignal): Promise<void> => {
  signal.throwIfAborted();
  if (folderSlots > 0) { folderSlots--; return Promise.resolve(); }
  return new Promise((resolve, reject) => {
    const cancel = (): void => { folderWaiters.delete(start); reject(signal.reason); };
    const start = (): void => {
      folderWaiters.delete(start);
      signal.removeEventListener("abort", cancel);
      resolve();
    };
    folderWaiters.add(start);
    signal.addEventListener("abort", cancel, { once: true });
  });
};

export const readFolders = async <T>(directories: readonly string[], signal: AbortSignal, read: (directory: string) => Promise<T>): Promise<T[]> => {
  const results: T[] = [];
  const pending = directories.entries();
  // Four slots bound in-flight reads, but a completed checkout otherwise stays in
  // the list until every other checkout finishes. Never return a partial inbox.
  let retained = 0;
  let failed = false;
  const worker = async (): Promise<void> => {
    for (const [index, directory] of pending) {
      await takeFolder(signal);
      try {
        if (failed) return;
        signal.throwIfAborted();
        const result = await read(directory);
        if (failed) return;
        signal.throwIfAborted();
        retained += Buffer.byteLength(JSON.stringify(result)) + 64;
        if (retained > 16 * 1024 * 1024) throw new PhoneRefusal(502, "phone_list_too_large", "Open this project on your Mac. Its list is too large for the phone.");
        results[index] = result;
      } catch (error) {
        failed = true;
        results.length = 0;
        throw error;
      } finally {
        const next = folderWaiters.values().next().value;
        if (next) next(); else folderSlots++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, directories.length) }, worker));
  return results;
};

export const createPhoneWire = (options: PhoneWireOptions): PhoneWire => {
  const { database, presence, drivers } = options;
  const staged = new Map<string, string>();
  const guard = createPromptGuard(database);
  const admissions = new Map<string, { digest: string; done: Promise<void> }>();
  let imageWrites = 0;
  let remote = new AbortController();
  const expireAdmission = (key: string): void => { setTimeout(() => admissions.delete(key), 5 * 60_000).unref(); };

  /** Every driver's answer, asked in parallel. A harness that fails is left out, so the others still show; when every one fails, the phone gets that failure, never an empty list. */
  const settled = async <T>(asked: readonly Promise<T[]>[]): Promise<T[]> => {
    const results = await Promise.allSettled(asked);
    const failed = results.find((result) => result.status === "rejected");
    if (failed !== undefined && results.every((result) => result.status === "rejected")) throw failed.reason;
    return results.flatMap((result) => result.status === "fulfilled" ? result.value : []);
  };
  /**
   * Each harness gets its own bound, and one that has not answered by then is left out too. Connect's
   * own drivers always answer, and are asked last: what they hold is then as new as the answer, so an
   * ask answered while a harness was slow does not come back to the phone after its reply.
   */
  const fromEvery = async <T>(ask: (driver: PhoneDriver, signal: AbortSignal) => Promise<T[]>, signal: AbortSignal, ms = harnessReadMs): Promise<T[]> => {
    const harnesses = drivers.filter((driver) => !connectOwn.has(driver.harness)).map((driver) => withinBound(signal, (bounded) => ask(driver, bounded), ms));
    await Promise.allSettled(harnesses);
    signal.throwIfAborted();
    return settled([...harnesses, ...drivers.filter((driver) => connectOwn.has(driver.harness)).map((driver) => ask(driver, signal))]);
  };
  /** The same for a list the phone needs at once, with the shorter bound. */
  const fromEveryNow = <T>(ask: (driver: PhoneDriver, signal: AbortSignal) => Promise<T[]>, signal: AbortSignal): Promise<T[]> => fromEvery(ask, signal, harnessListMs);
  /** The driver for a session id. A session the phone has not seen yet is looked for once. */
  const driverOf = async (sessionId: string, signal: AbortSignal): Promise<PhoneDriver> => {
    const found = drivers.find((driver) => driver.owns(sessionId));
    if (found !== undefined) return found;
    await sessionList(signal);
    const later = drivers.find((driver) => driver.owns(sessionId));
    if (later === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
    return later;
  };
  /** The project id for each folder, from the last list, so every harness's session in a folder shows under one project. */
  let folderIds = new Map<string, string>();
  /** One project per folder. The first harness to name a folder keeps its id; the newest time wins. `quick` leaves out a harness slow to answer, and so keeps the ids it had. */
  const readProjects = async (signal: AbortSignal, quick: boolean, purpose?: "display"): Promise<WireItem[]> => {
    const byFolder = new Map<string, WireItem>();
    const list = (driver: PhoneDriver, bounded: AbortSignal) => driver.projects(bounded, purpose);
    for (const project of await (quick ? fromEveryNow(list, signal) : fromEvery(list, signal))) {
      const known = byFolder.get(String(project.canonical));
      if (known === undefined) byFolder.set(String(project.canonical), project);
      else if (updated(project) > updated(known)) byFolder.set(String(project.canonical), { ...known, time: project.time });
    }
    signal.throwIfAborted();
    if (!quick) folderIds = new Map([...byFolder].map(([folder, project]) => [folder, String(project.id)]));
    return [...byFolder.values()].sort((left, right) => updated(right) - updated(left));
  };
  // Share display inventory only. File access and session creation ask for a fresh list.
  // The inbox's shorter deadline must not shorten a full project or session list.
  const quickProjects = shareInventory(signal => readProjects(signal, true, "display"));
  const fullProjects = shareInventory(signal => readProjects(signal, false, "display"));
  const projects = (signal: AbortSignal, quick = false): Promise<WireItem[]> =>
    (quick ? quickProjects : fullProjects)(AbortSignal.any([remote.signal, signal]));
  const placed = (session: WireItem): WireItem => {
    const id = folderIds.get(String((session.location as WireItem | undefined)?.directory));
    return id === undefined || id === session.projectID ? session : { ...session, projectID: id };
  };
  const folderOf = async (query: URLSearchParams, signal: AbortSignal, quick = false): Promise<string> => query.get("location[directory]") || String((await projects(signal, quick))[0]?.canonical ?? homedir());
  const located = async (asked: Asked, data: unknown, quick = false): Promise<Answer> => {
    // A list still being asked for and its folder are asked for together, so neither waits on the other.
    const [directory, value] = await Promise.all([folderOf(asked.query, asked.signal, quick), data]);
    return [200, { location: { directory }, data: value }];
  };
  const sessions = async (signal: AbortSignal): Promise<WireItem[]> => {
    const [found] = await Promise.all([fromEvery((driver, bounded) => driver.sessions(bounded), signal), projects(signal).catch(() => undefined)]);
    return found.map(placed);
  };
  // Home, sidebar and search ask for the same inventory with different filters. Share only
  // overlapping list reads. A disconnected tab must not abort another tab's snapshot.
  let listing: Promise<void> | undefined;
  const freshSessions = () => shareInventory(async signal => {
    // Wait out an invalidated scan without retaining its rows or joining its result.
    while (listing) {
      const draining = listing;
      await untilStopped(signal, () => draining);
    }
    signal.throwIfAborted();
    const scan = sessions(signal);
    listing = scan.then(() => undefined, () => undefined);
    try { return await scan; } finally { listing = undefined; }
  });
  let sharedSessions = freshSessions();
  const sessionList = (signal: AbortSignal): Promise<WireItem[]> => sharedSessions(AbortSignal.any([remote.signal, signal]));
  /* The asks the phone shows at once: a stuck harness never holds them, and a program's ask, which Connect holds itself, is always there. */
  // A session sync must not scan every checkout, or turn a slow harness into an empty inbox.
  // Connect can also hold an approval against a native harness session.
  const requests = async (kind: "permissions" | "forms", signal: AbortSignal, session?: string): Promise<Located> => {
    if (session === undefined) return fromEveryNow((driver, bounded) => driver[kind](bounded), signal);
    const owner = await driverOf(session, signal);
    const found = connectOwn.has(owner.harness) ? [] : await withinBound(signal, bounded => owner[kind](bounded, session), harnessReadMs);
    for (const driver of drivers) if (connectOwn.has(driver.harness)) found.push(...await driver[kind](signal));
    return found.filter(({ item }) => item.sessionID === session);
  };
  const opencode = (): PhoneDriver | undefined => drivers.find((candidate) => candidate.harness === "opencode");
  /** The project folder a request names. The phone reaches project folders only. */
  const projectFolder = async (query: URLSearchParams, signal: AbortSignal): Promise<string> => {
    const folders = await readProjects(signal, false);
    const directory = query.get("location[directory]") || String(folders[0]?.canonical ?? homedir());
    if (!folders.some((project) => project.canonical === directory)) throw new PhoneRefusal(403, "phone_not_allowed", "That folder is not a project on this Mac.");
    return directory;
  };
  /** Inline screenshots never go through the filesystem. */
  const filesOf = async (value: unknown, signal: AbortSignal): Promise<PhoneFile[]> => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 64) throw bad("That message names too many files.");
    if (value.length === 0) return [];
    const folders = value.some(file => record(file) && typeof file.uri === "string" && file.uri.startsWith("file:"))
      ? (await readProjects(signal, false)).map((project) => String(project.canonical)) : [];
    let remaining = 3 * 1024 * 1024;
    let images = 0;
    const files = value.map((file): PhoneFile => {
      if (record(file) && typeof file.uri === "string" && file.uri.startsWith("data:image/")) {
        const prefix = /^data:(image\/(?:png|jpeg|webp));base64,/.exec(file.uri);
        if (!prefix || ++images > 4) throw bad("Send up to four PNG, JPEG or WebP images.");
        const encoded = file.uri.slice(prefix[0].length);
        const bytes = Buffer.from(encoded, "base64");
        remaining -= bytes.length;
        if (remaining < 0) throw bad("Send at most 3 MiB of images at once.");
        const mime = prefix[1]!;
        const valid = mime === "image/png" ? bytes.subarray(0, 16).toString("hex") === "89504e470d0a1a0a0000000d49484452" && bytes.subarray(-8).toString("hex") === "49454e44ae426082"
          : mime === "image/jpeg" ? bytes.subarray(0, 3).toString("hex") === "ffd8ff" && bytes.subarray(-2).toString("hex") === "ffd9"
          : bytes.toString("latin1", 0, 4) === "RIFF" && bytes.toString("latin1", 8, 15) === "WEBPVP8" && bytes.readUInt32LE(4) + 8 === bytes.length;
        if (!valid || bytes.toString("base64") !== encoded) throw bad("That image is invalid. Choose another screenshot.");
        const name = text(file.name, 255) && !/[\\/\x00-\x1f]/.test(file.name) ? file.name : `image-${images}.${mime.slice(6)}`;
        return { url: file.uri, name, mime };
      }
      if (!record(file) || !text(file.uri, 8192)) throw bad("That file is not one Connect can send on.");
      if (!file.uri.startsWith("file:")) throw bad("The phone cannot send attachments yet.");
      let path: string;
      try { path = fileURLToPath(new URL(file.uri)); } catch { throw bad("That file is not one Connect can send on."); }
      if (!folders.some((folder) => insideProject(path, folder))) throw new PhoneRefusal(403, "phone_not_allowed", "That file is not in a project on this Mac.");
      return { url: file.uri, name: text(file.name, 512) ? file.name : path.slice(path.lastIndexOf(sep) + 1), path };
    });
    // A lexical prefix alone also admits links to files outside the project.
    for (const file of files) {
      if (file.path === undefined) continue;
      signal.throwIfAborted();
      const canonical = await realpath(file.path).catch(() => undefined);
      if (!canonical || canonical !== resolve(file.path) || !folders.some(folder => insideProject(canonical, folder))) throw new PhoneRefusal(403, "phone_not_allowed", "That file is not in a project on this Mac.");
      const kind = await stat(canonical).catch(() => undefined);
      if (!kind?.isFile() && !kind?.isDirectory()) throw bad("Choose a regular file or folder.");
    }
    return files;
  };
  const catalogs = new Map<string, (signal: AbortSignal) => Promise<PhoneCatalog>>();
  const catalog = async (asked: Asked): Promise<PhoneCatalog> => {
    const driver = opencode() ?? drivers[0];
    if (driver === undefined) return { models: [], model: null, providers: [], agents: [] };
    // A harness late with its catalog is one the phone cannot use now, not a fault in Connect.
    return withinBound(AbortSignal.any([remote.signal, asked.signal]), async (bounded) => {
      const directory = await folderOf(asked.query, bounded);
      bounded.throwIfAborted();
      let pending = catalogs.get(directory);
      if (!pending) {
        pending = shareInventory(
          signal => withinBound(signal, read => driver.catalog(directory, read), harnessReadMs),
          () => { if (catalogs.get(directory) === pending) catalogs.delete(directory); },
        );
        catalogs.set(directory, pending);
      }
      return pending(bounded);
    }, harnessReadMs)
      .catch((error: unknown) => { throw (error as Error | undefined)?.name === "TimeoutError" ? new PhoneRefusal(503, "agent_unavailable", "An agent on this Mac did not answer in time.") : error; });
  };
  const choiceOf = (metadata: unknown): PhoneChoice => {
    if (metadata === undefined) return {};
    if (!record(metadata)) throw bad("That request is not one Connect can send on.");
    const { agent, model } = metadata;
    if (agent !== undefined && !text(agent, 128)) throw bad("That agent name is not one Connect can send on.");
    if (model !== undefined && (!record(model) || !text(model.providerID, 128) || !text(model.modelID ?? model.id, 128))) throw bad("That model is not one Connect can send on.");
    return { ...(agent === undefined ? {} : { agent }), ...(model === undefined ? {} : { model: { id: String(model.modelID ?? model.id), providerID: String(model.providerID) } }) };
  };

  /** The live events of every harness, to each phone that follows them. Harness streams run while a phone listens. */
  const listeners = new Set<(frame: string) => void>();
  let following: AbortController | undefined;
  // OpenCode derives durable transcript row IDs from event IDs. A new ID here breaks later lookups.
  const frame = (type: string, data: WireItem, directory = "", stamp?: EventStamp): string => `data: ${JSON.stringify({ id: stamp?.id ?? ascendingId("evt"), created: stamp?.created ?? Date.now(), type, ...(directory === "" ? {} : { location: { directory } }), data })}\n\n`;
  const emit: PhoneEmit = (type, data, directory, stamp) => {
    if (/^(model|agent|provider)\.updated$/.test(type)) catalogs.delete(directory);
    if (/^session\.(created|updated|renamed|archived|unarchived|deleted|execution\.)/.test(type)) sharedSessions = freshSessions();
    const sent = frame(type, type === "session.created" ? placed(data) : data, directory, stamp);
    for (const listener of listeners) listener(sent);
  };
  const follow = (driver: PhoneDriver, signal: AbortSignal): void => {
    void (async () => {
      while (!signal.aborted) {
        await driver.events(emit, signal).catch(() => undefined);
        await delay(2000, undefined, { signal }).catch(() => undefined);
      }
    })();
  };
  const listen = (listener: (frame: string) => void): () => void => {
    listeners.add(listener);
    if (following === undefined) { following = new AbortController(); for (const driver of drivers) follow(driver, following.signal); }
    return () => { listeners.delete(listener); if (listeners.size === 0) { following?.abort(); following = undefined; } };
  };

  const empty = (asked: Asked): Promise<Answer> => located(asked, []);
  const none = async (): Promise<Answer> => [204];
  const routes: readonly Route[] = [
    { method: "GET", path: /^\/api\/info$/, name: "info", handle: async () => [200, { version: "2.5.1", pid: process.pid, urls: [], paths: { tmp: "" }, capabilities: { persistentPty: false } }] },
    { method: "GET", path: /^\/api\/project$/, name: "project.list", handle: async ({ signal }) => [200, await projects(signal)] },
    {
      method: "GET", path: /^\/api\/location$/, name: "location", handle: async ({ query, signal }) => {
        const folders = await projects(signal);
        const directory = query.get("location[directory]") || String(folders[0]?.canonical ?? homedir());
        const project = folders.find((candidate) => candidate.canonical === directory);
        return [200, { directory, project: { id: project?.id ?? "global", directory, canonical: directory } }];
      },
    },
    { method: "GET", path: /^\/api\/model$/, name: "model.list", handle: async (asked) => located(asked, catalog(asked).then((found) => found.models)) },
    { method: "GET", path: /^\/api\/model\/default$/, name: "model.default", handle: async (asked) => located(asked, catalog(asked).then((found) => found.model)) },
    { method: "GET", path: /^\/api\/provider$/, name: "provider.list", handle: async (asked) => located(asked, catalog(asked).then((found) => found.providers)) },
    { method: "GET", path: /^\/api\/agent$/, name: "agent.list", handle: async (asked) => located(asked, catalog(asked).then((found) => found.agents)) },
    ...["integration", "mcp", "reference", "shell", "skill", "command"].map((name): Route => ({ method: "GET", path: new RegExp(`^/api/${name}$`), name, handle: empty })),
    {
      method: "GET", path: /^\/api\/fs\/find$/, name: "fs.find", handle: async ({ query, signal }) => {
        const directory = await projectFolder(query, signal);
        const words = query.get("query") ?? "";
        if (words.length > 512) throw bad("Search for fewer words.");
        const limit = Math.min(Math.max(Number(query.get("limit") ?? 50) || 50, 1), 200);
        const finder = opencode();
        const found = finder?.find === undefined ? [] : await finder.find(directory, words, query.get("type") === "file" ? "file" : undefined, limit, signal);
        return [200, { location: { directory }, data: found }];
      },
    },
    { method: "GET", path: /^\/api\/mcp\/resource$/, name: "mcp.resource", handle: (asked) => located(asked, { resources: [], templates: [] }) },
    { method: "GET", path: /^\/api\/vcs$/, name: "vcs", handle: (asked) => located(asked, { branch: {} }) },
    { method: "GET", path: /^\/api\/experimental\/flag$/, name: "flag", handle: (asked) => located(asked, {}) },
    { method: "GET", path: /^\/api\/experimental\/usage\/limits$/, name: "usage", handle: (asked) => located(asked, null) },
    { method: "GET", path: /^\/api\/config$/, name: "config", handle: async () => [200, []] },
    { method: "GET", path: /^\/api\/worktree$/, name: "worktree.list", handle: async () => [200, []] },
    { method: "POST", path: /^\/api\/worktree\/refresh$/, name: "worktree.refresh", handle: none },
    { method: "GET", path: /^\/api\/experimental\/(automation|job)$/, name: "experimental.list", handle: async () => [200, { data: [] }] },
    { method: "POST", path: /^\/api\/rpc\/[^/]+\/[^/]+$/, name: "rpc", handle: async () => [200, { output: null }] },
    { method: "GET", path: /^\/api\/permission\/request$/, name: "permission.list", handle: async (asked) => located(asked, requests("permissions", asked.signal).then((found) => found.map(({ item }) => item)), true) },
    { method: "GET", path: /^\/api\/form$/, name: "form.list", handle: async (asked) => located(asked, requests("forms", asked.signal).then((found) => found.map(({ item }) => item)), true) },
    {
      method: "GET", path: /^\/api\/session$/, name: "session.list", handle: async ({ query, signal }) => {
        const parent = query.get("parentID");
        const directory = query.get("directory");
        const project = query.get("project");
        const search = query.get("search")?.toLowerCase();
        const archived = query.get("archived") === "true";
        const limit = Math.min(Math.max(Number(query.get("limit") ?? 100) || 100, 1), 1000);
        const snapshot = await sessionList(signal);
        const kept = snapshot.filter((session) => {
          if (parent === "null" ? session.parentID !== undefined : parent !== null && session.parentID !== parent) return false;
          if (directory !== null && (session.location as WireItem).directory !== directory) return false;
          if (project !== null && session.projectID !== project) return false;
          if (search !== undefined && !String(session.title ?? "").toLowerCase().includes(search)) return false;
          return ((session.time as WireItem).archived !== undefined) === archived;
        }).sort((left, right) => query.get("order") === "asc" ? updated(left) - updated(right) : updated(right) - updated(left));
        return [200, { data: kept.slice(0, limit), cursor: { previous: null, next: null } }];
      },
    },
    {
      method: "GET", path: /^\/api\/session\/active$/, name: "session.active", handle: async ({ signal }) => {
        const active = await fromEvery((driver, bounded) => driver.active(bounded), signal);
        return [200, { data: Object.fromEntries(active.map((id) => [id, { type: "running" }])) }];
      },
    },
    {
      method: "POST", path: /^\/api\/session$/, name: "session.create", handle: async ({ input, signal }) => {
        const id = input.id ?? ascendingId("ses");
        if (typeof id !== "string" || !/^ses_[A-Za-z0-9]{1,64}$/.test(id)) throw bad("That session id is not one Connect can use.");
        if (input.parentID !== undefined && input.parentID !== null) throw bad("A phone cannot start a sub session.");
        const location = input.location;
        const folders = await readProjects(signal, false);
        const directory = record(location) && typeof location.directory === "string" ? location.directory : String(folders[0]?.canonical ?? "");
        if (!folders.some((project) => project.canonical === directory)) throw new PhoneRefusal(403, "phone_not_allowed", "That folder is not a project on this Mac.");
        const driver = drivers.find((candidate) => candidate.harness === "opencode");
        if (driver === undefined) throw new PhoneRefusal(503, "agent_unavailable", "No agent on this Mac can start a session.");
        const model = record(input.model) ? { modelID: input.model.id, providerID: input.model.providerID } : undefined;
        return [200, { data: await driver.create(id, directory, choiceOf({ ...(text(input.agent, 128) ? { agent: input.agent } : {}), ...(model === undefined ? {} : { model }) }), signal) }];
      },
    },
    { method: "GET", path: sessionPath(), name: "session.get", handle: async ({ params, signal }) => [200, { data: placed(await (await driverOf(params[0]!, signal)).session(params[0]!, signal)) }] },
    {
      method: "PATCH", path: sessionPath(), name: "session.update", handle: async ({ params, input, signal }) => {
        const { title, archived } = input;
        if (title !== undefined && !(typeof title === "string" && title.trim().length >= 1 && title.length <= 512)) throw bad("Write a title of up to 512 characters.");
        if (archived !== undefined && typeof archived !== "boolean") throw bad("That change is not one Connect can make.");
        const driver = await driverOf(params[0]!, signal);
        if (driver.update === undefined) throw new PhoneRefusal(403, "phone_not_allowed", "Rename and archive this session in the harness on your Mac.");
        await driver.update(params[0]!, { ...(title === undefined ? {} : { title: title.trim() }), ...(archived === undefined ? {} : { archived }) }, signal);
        return [204];
      },
    },
    {
      method: "GET", path: sessionPath("/message"), name: "session.messages", handle: async ({ params, query, signal }) => {
        const limit = Math.trunc(Math.min(Math.max(Number(query.get("limit") ?? 50) || 50, 1), 200));
        const cursor = query.get("cursor") ?? "";
        // Only updated clients can keep opaque descending cursors across a reconnect.
        const order = query.get("order");
        if (order !== null && order !== "asc" && order !== "desc") throw bad("Invalid message order.");
        const ascending = cursor.startsWith("asc:") || order === "asc";
        const descending = cursor.startsWith("desc:");
        const native = ascending || descending || (!cursor && query.get("paging") === "native");
        const offsetText = cursor.replace(/^asc:/, "");
        const from = /^\d*$/.test(offsetText) ? Number(offsetText) : NaN;
        const type = query.get("type");
        if (cursor.length > 4096 || (cursor && order !== null) || cursor === "asc:" || cursor === "desc:" ||
            (!ascending && !descending && !Number.isSafeInteger(from))) throw bad("Invalid message cursor.");
        if (type !== null && !/^[a-z-]{1,32}$/.test(type)) throw bad("Invalid message type.");
        const items = await (await driverOf(params[0]!, signal)).messages(params[0]!, signal, { native, limit, from, ascending, cursor, type });
        if (!Array.isArray(items)) return [200, items];
        if (!Number.isSafeInteger(from) || from < 0) throw bad("Invalid message cursor.");
        const rows = type === null ? items : items.filter(item => item.type === type);
        if (ascending) rows.reverse();
        const offset = (n: number): string => `${ascending ? "asc:" : ""}${n}`;
        const data: WireItem[] = [];
        let bytes = 0;
        for (const item of rows.slice(from, from + limit)) {
          bytes += Buffer.byteLength(JSON.stringify(item));
          if (bytes > historyBytes) {
            if (!data.length) throw oversizedMessage();
            break;
          }
          data.push(item);
        }
        return [200, { data, cursor: { previous: from > 0 ? offset(Math.max(from - limit, 0)) : undefined, next: from + data.length < rows.length ? offset(from + data.length) : undefined } }];
      },
    },
    {
      method: "GET", path: sessionPath("/message/([^/]+)"), name: "session.message", handle: async ({ params, signal }) => {
        const items = await (await driverOf(params[0]!, signal)).messages(params[0]!, signal, { messageID: params[1]! });
        const found = (Array.isArray(items) ? items : items.data).find((item) => item.id === params[1]);
        if (found === undefined) throw new PhoneRefusal(404, "phone_not_found", "That message is not in this session.");
        if (Buffer.byteLength(JSON.stringify(found)) > historyBytes) throw oversizedMessage();
        return [200, { data: found }];
      },
    },
    {
      method: "POST", path: sessionPath("/prompt"), name: "session.prompt", handle: async ({ action, deviceId, params, input, signal }) => {
        const enabled = remote.signal;
        if (typeof input.text !== "string" || input.text.length > 65_536) throw bad("Write a message of up to 65536 characters.");
        const files = await filesOf(input.files, signal);
        // An empty composer can still carry a screenshot. Keep path-only and empty sends out.
        const images = files.some(file => file.mime);
        if (!input.text.trim() && !images) throw bad("Write a message or attach a screenshot.");
        const id = input.id ?? ascendingId("msg");
        if (typeof id !== "string" || !/^msg_[A-Za-z0-9]{1,64}$/.test(id)) throw bad("That message id is not one Connect can use.");
        const choice = choiceOf(input.metadata);
        const requested = params[0]!;
        const driver = await driverOf(requested, signal);
        if (images && driver !== opencode()) throw bad("Send screenshots to an OpenCode session on this Mac.");
        const { canonical, alias } = driver.promptSession
          ? await driver.promptSession(requested, AbortSignal.any([enabled, signal]))
          : { canonical: requested, alias: undefined };
        if (requested !== canonical && requested !== alias) throw new PhoneRefusal(409, "phone_conflict", "That session id has changed.");
        const keyOf = (session: string) => createHash("sha256").update(JSON.stringify([deviceId, session, id])).digest("hex");
        const key = keyOf(canonical);
        const marker = { ...action, operation: "prompt.admission", target: key };
        const digest = createHash("sha256").update(action.body).digest("hex");
        const previous = admissions.get(key);
        if (previous && previous.digest !== digest) throw new PhoneRefusal(409, "phone_conflict", "That message id has already been used.");
        // A join consumes the same durable recovery as a retry after eviction or restart.
        if (previous) await untilStopped(signal, () => previous.done.catch(error => {
          // A concurrent join must not turn a pre-spawn refusal into a new send.
          if (admissions.get(key) !== previous) throw error;
          // The original socket's failure says nothing about the native effect.
        }));
        signal.throwIfAborted();
        enabled.throwIfAborted();
        const full = admissions.size >= 256 || (images && imageWrites >= 2);
        // Older markers used either spelling. The request audit keeps the original path.
        const oldTarget = input.id == null ? undefined : action.target;
        const legacyTargets = new Set<string>();
        if (oldTarget !== undefined) {
          legacyTargets.add(oldTarget);
          legacyTargets.add(`POST /api/session/${encodeURIComponent(canonical)}/prompt`);
          if (alias !== undefined) legacyTargets.add(`POST /api/session/${encodeURIComponent(alias)}/prompt`);
        }
        const decision = guard(marker, digest, full, {
          versioned: /^msg_[a-f0-9]{12}[A-Za-z0-9]{14}PhoneV2$/.test(id),
          alternateTarget: alias !== undefined && alias !== canonical ? keyOf(alias) : undefined,
          legacyTargets: [...legacyTargets],
        });
        if (decision === "busy") throw new PhoneRefusal(409, "phone_busy", "Wait for earlier messages to finish, then send again.");
        if (decision === "conflict") throw new PhoneRefusal(409, "phone_conflict", "That message id has already been used.");
        if (decision === "uncertain") throw new PhoneRefusal(409, "phone_uncertain", "Check the session on your Mac before sending again.");
        if (decision === "dispatch") {
          // A lost link stops the reply, not an image admission shared with its retry.
          // Turning off the phone remote still stops the write.
          const dispatch = AbortSignal.any([enabled, images ? AbortSignal.timeout(120_000) : signal]);
          const done = driver.prompt(canonical, id, input.text, choice, files, dispatch).then(() => {
            recordPhoneAction(database, marker, "answered", 200);
          });
          admissions.set(key, { digest, done });
          // A link can disappear before the harness answers. Count the actual write,
          // not its socket, and let an identical retry join even at capacity.
          if (images) imageWrites++;
          try { await done; } catch (error) {
            // Claude alone reports busy before spawning. All other failures leave the claim open.
            if (driver.harness === "claude" && error instanceof PhoneRefusal && error.status === 409 && error.code === "phone_busy") {
              recordPhoneAction(database, marker, "answered", 409);
              admissions.delete(key);
            }
            throw error;
          } finally {
            if (images) imageWrites--;
            if (admissions.has(key)) expireAdmission(key);
          }
        }
        const delivery = input.delivery === "queue" ? "queue" : "steer";
        return [200, { data: { id, sessionID: params[0], time: { created: Date.now() }, type: "user", payload: { text: input.text, files: files.filter(file => !file.mime).map(file => ({ uri: file.url, name: file.name })), agents: [], metadata: record(input.metadata) ? input.metadata : {} }, delivery } }];
      },
    },
    {
      method: "POST", path: sessionPath("/interrupt"), name: "session.interrupt", handle: async ({ params, signal }) => {
        const driver = await driverOf(params[0]!, signal);
        const busy = await driver.busy(params[0]!, signal);
        if (busy) await driver.interrupt(params[0]!, signal);
        return [200, { interrupted: busy }];
      },
    },
    {
      method: "POST", path: /^\/api\/experimental\/session\/([^/]+)\/wait$/, name: "session.wait", handle: async ({ params, signal }) => {
        const driver = await driverOf(params[0]!, signal);
        for (let tries = 0; tries < 60 && await driver.busy(params[0]!, signal); tries += 1) await delay(250, undefined, { signal });
        return [204];
      },
    },
    {
      method: "POST", path: sessionPath("/revert/stage"), name: "session.revert", handle: async ({ params, input, signal }) => {
        if (!text(input.messageID, 128)) throw bad("Name the message to go back to.");
        await (await driverOf(params[0]!, signal)).revert(params[0]!, input.messageID, signal);
        staged.set(params[0]!, input.messageID);
        return [200, { data: { messageID: input.messageID, files: [] } }];
      },
    },
    {
      method: "POST", path: sessionPath("/revert/commit"), name: "session.revert.commit", handle: async ({ params }) => {
        const to = staged.get(params[0]!);
        staged.delete(params[0]!);
        if (to !== undefined) emit("session.revert.committed", { sessionID: params[0]!, to }, "");
        return [204];
      },
    },
    { method: "DELETE", path: sessionPath("/revert"), name: "session.revert.clear", handle: async ({ params, signal }) => { staged.delete(params[0]!); await (await driverOf(params[0]!, signal)).revert(params[0]!, undefined, signal); return [204]; } },
    { method: "GET", path: sessionPath("/diff"), name: "session.diff", handle: async ({ params, signal }) => [200, { data: await (await driverOf(params[0]!, signal)).diff(params[0]!, signal) }] },
    { method: "GET", path: sessionPath("/inbox"), name: "session.inbox", handle: async () => [200, { data: [] }] },
    {
      method: "POST", path: sessionPath("/view"), name: "session.view", handle: async ({ params, input, signal }) => {
        const { idle } = input;
        if (typeof idle !== "number" || !Number.isSafeInteger(idle) || idle < 0) throw bad("Expected a completion time.");
        const driver = await driverOf(params[0]!, signal);
        await driver.view?.(params[0]!, idle, signal);
        return [204];
      },
    },
    ...["agent", "model"].map((name): Route => ({ method: "POST", path: sessionPath(`/${name}`), name: `session.${name}`, handle: none })),
    { method: "GET", path: /^\/api\/experimental\/session\/[^/]+\/terminal$/, name: "session.terminal", handle: async () => [200, { data: [] }] },
    { method: "GET", path: sessionPath("/permission"), name: "session.permissions", handle: async ({ params, signal }) => [200, { data: (await requests("permissions", signal, params[0]!)).map(({ item }) => item) }] },
    {
      method: "GET", path: sessionPath("/permission/([^/]+)"), name: "session.permission", handle: async ({ params, signal }) => {
        const found = (await requests("permissions", signal, params[0]!)).find(({ item }) => item.id === params[1]);
        if (found === undefined) throw new PhoneRefusal(404, "phone_not_found", "That request was already answered.");
        return [200, { data: found.item }];
      },
    },
    {
      method: "POST", path: sessionPath("/permission/([^/]+)/reply"), name: "permission.reply", handle: async ({ deviceId, params, input, signal, presence: answered }) => {
        const [sessionId, requestId] = params as [string, string];
        const decision = input.decision;
        if (decision !== "once" && decision !== "always" && decision !== "reject") throw bad("Answer once, always or reject.");
        if (input.message !== undefined && !text(input.message, 4096)) throw bad("That note is too long.");
        const driver = drivers.find((each) => each.holds?.(requestId) === true) ?? await driverOf(sessionId, signal);
        if (driver.decide !== undefined) return await driver.decide(deviceId, sessionId, requestId, decision, answered, signal);
        // A yes, "always" too, needs a fresh passkey answer for exactly this request when the window would ask Touch ID or the owner's press.
        if (decision !== "reject" && presence.needed(requestId)) {
          if (answered === undefined) {
            const asked = presence.ask(deviceId, sessionId, requestId);
            if (asked === undefined) throw new PhoneRefusal(403, "phone_passkey_missing", "This phone has no passkey on this Mac. Pair it again.");
            return [428, { error: { code: "phone_presence_required", message: "Confirm it's you with Face ID on the phone." }, presence: asked }];
          }
          let assertion: unknown;
          try { assertion = JSON.parse(Buffer.from(answered, "base64url").toString("utf8")); } catch { assertion = undefined; }
          if (!presence.check(deviceId, sessionId, requestId, assertion)) throw new PhoneRefusal(403, "phone_presence_refused", "That Face ID answer does not check. Try again.");
        }
        await driver.reply(sessionId, requestId, decision, input.message as string | undefined, signal);
        return [204];
      },
    },
    { method: "GET", path: sessionPath("/form"), name: "session.forms", handle: async ({ params, signal }) => [200, { data: (await requests("forms", signal, params[0]!)).map(({ item }) => item) }] },
    {
      method: "GET", path: sessionPath("/form/([^/]+)"), name: "session.form", handle: async ({ params, signal }) => {
        const found = (await requests("forms", signal, params[0]!)).find(({ item }) => item.id === params[1]);
        if (found === undefined) throw new PhoneRefusal(404, "phone_not_found", "That question was already answered.");
        return [200, { data: { ...found.item, state: { status: "pending" } } }];
      },
    },
    {
      method: "POST", path: sessionPath("/form/([^/]+)/reply"), name: "form.reply", handle: async ({ params, input, signal }) => {
        if (!record(input.answer)) throw bad("Send an answer to each question.");
        await (await driverOf(params[0]!, signal)).answer(params[0]!, params[1]!, input.answer, signal);
        return [204];
      },
    },
    { method: "DELETE", path: sessionPath("/form/([^/]+)"), name: "form.cancel", handle: async ({ params, signal }) => { await (await driverOf(params[0]!, signal)).answer(params[0]!, params[1]!, undefined, signal); return [204]; } },
  ];

  /** Writes the answered row and answers. */
  const answer = (reply: PhoneReply, action: PhoneActionV1, status: number, value?: unknown): void => {
    recordPhoneAction(database, action, "answered", status);
    reply.head(status, "application/json");
    if (value !== undefined) reply.body(Buffer.from(JSON.stringify(value)));
    reply.end();
  };
  const refusal = (code: string, message: string): WireItem => ({ error: { code, message }, message });

  return {
    request: (deviceId, method, target, body, reply, answered) => {
      const path = target.pathname;
      if (method === "GET" && path === "/api/event") {
        recordPhoneAction(database, { deviceId, operation: "events", target: path, body }, "asked");
        recordPhoneAction(database, { deviceId, operation: "events", target: path, body }, "answered", 200);
        reply.head(200, "text/event-stream");
        const send = (chunk: string): void => reply.body(Buffer.from(chunk));
        send(frame("server.connected", { stream: randomUUID() }));
        const beat = setInterval(() => send(": heartbeat\n\n"), 10_000);
        const stop = listen(send);
        return () => { clearInterval(beat); stop(); };
      }
      let params: string[] = [];
      const route = routes.find((candidate) => { if (candidate.method !== method) return false; const matched = candidate.path.exec(path); if (matched === null) return false; params = matched.slice(1).map(decodeURIComponent); return true; });
      if (route === undefined) {
        const action = { deviceId, operation: "refused", target: `${method} ${path}`, body };
        recordPhoneAction(database, action, "asked");
        answer(reply, action, 403, refusal("phone_not_allowed", "A phone cannot reach that. It stays in Connect on your Mac."));
        return () => undefined;
      }
      // Every request is written down, a read too, before and after.
      // Legacy prompts had no durable identity. Keep those distinguishable
      // after restart so older phones can still send new IDs on guarded sessions.
      const operation = route.name === "session.prompt" ? "session.prompt.guarded" : route.name;
      const action = { deviceId, operation: `${operation}${answered === undefined ? "" : " with passkey"}`, target: `${method} ${path}`, body };
      recordPhoneAction(database, action, "asked");
      let input: WireItem = {};
      if (body.length > 0) {
        try { const parsed = JSON.parse(body.toString("utf8")) as unknown; if (!record(parsed)) throw new Error("shape"); input = parsed; } catch { answer(reply, action, 400, refusal("phone_bad_request", "That request is not one Connect can send on.")); return () => undefined; }
      }
      if (body.length > 128 * 1024) {
        const inline = Array.isArray(input.files) ? input.files.reduce<number>((size, file) => size + (record(file) && typeof file.uri === "string" && file.uri.startsWith("data:image/") ? file.uri.length : 0), 0) : 0;
        if (route.name !== "session.prompt" || body.length - inline > 128 * 1024) {
          answer(reply, action, 413, refusal("too_large", "Shorten the message or remove attachments."));
          return () => undefined;
        }
      }
      const stop = new AbortController();
      void route.handle({ action, deviceId, params, query: target.searchParams, input, signal: stop.signal, ...(answered === undefined ? {} : { presence: answered }) }).then(
        ([status, value]) => {
          if (method !== "GET" && status < 300) sharedSessions = freshSessions();
          if (!stop.signal.aborted) answer(reply, action, status, value);
        },
        (error: unknown) => {
          if (stop.signal.aborted) return;
          if (!(error instanceof PhoneRefusal)) { answer(reply, action, 502, refusal("agent_unavailable", "The agent on this Mac did not answer.")); return; }
          answer(reply, action, error.status, refusal(error.code, error.message));
        },
      );
      return () => stop.abort();
    },
    close: () => {
      sharedSessions = freshSessions();
      catalogs.clear();
      remote.abort();
      remote = new AbortController();
      following?.abort();
      following = undefined;
      listeners.clear();
    },
  };
};
