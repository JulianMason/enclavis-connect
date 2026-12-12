/*
 * The phone wire: the one harness neutral API a paired phone speaks, OpenCode's 2.x /api shape. Each
 * harness has a driver that reads and drives its own sessions; a session's id names its harness. The
 * routes the phone app does not need answer empty. A yes to a permission needs the phone's passkey.
 * See docs/design/phone-remote.md.
 */
import { randomBytes, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { sep } from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as delay } from "node:timers/promises";
import type { PhonePresence } from "./phone-presence.js";
import { recordPhoneAction, type PhoneActionV1 } from "../persistence/phone-action-store.js";

export type WireItem = Record<string, unknown>;
export type PhoneEmit = (type: string, data: WireItem, directory: string) => void;
export interface PhoneReply { head(status: number, contentType: string): void; body(chunk: Buffer): void; end(): void; reset(): void }
export interface PhoneChoice { readonly agent?: string; readonly model?: { readonly id: string; readonly providerID: string } }
/** A project file the phone mentions in a prompt: its file: URL, a line range kept, and its path on this Mac. */
export interface PhoneFile { readonly url: string; readonly name: string; readonly path: string }
export interface PhoneCatalog { readonly models: WireItem[]; readonly model: WireItem | null; readonly providers: WireItem[]; readonly agents: WireItem[] }
type Located = { readonly directory: string; readonly item: WireItem }[];
export type Answer = readonly [status: number, value?: unknown];

/** A request the phone wire answers with a plain refusal. */
export class PhoneRefusal extends Error {
  constructor(readonly status: number, readonly code: string, message: string) { super(message); }
}

/** One harness's sessions in 2.x shapes. Messages come newest first. */
export interface PhoneDriver {
  readonly harness: string;
  owns(sessionId: string): boolean;
  projects(signal: AbortSignal): Promise<WireItem[]>;
  sessions(signal: AbortSignal): Promise<WireItem[]>;
  active(signal: AbortSignal): Promise<string[]>;
  session(sessionId: string, signal: AbortSignal): Promise<WireItem>;
  messages(sessionId: string, signal: AbortSignal): Promise<WireItem[]>;
  create(sessionId: string, directory: string, choice: PhoneChoice, signal: AbortSignal): Promise<WireItem>;
  prompt(sessionId: string, messageId: string, text: string, choice: PhoneChoice, files: readonly PhoneFile[], signal: AbortSignal): Promise<void>;
  /** Renames or archives a session. A driver without it leaves that to the harness on the Mac. */
  update?(sessionId: string, change: { readonly title?: string; readonly archived?: boolean }, signal: AbortSignal): Promise<void>;
  interrupt(sessionId: string, signal: AbortSignal): Promise<void>;
  busy(sessionId: string, signal: AbortSignal): Promise<boolean>;
  /** Takes the session back to before a message, or undoes that when no message is named. */
  revert(sessionId: string, messageId: string | undefined, signal: AbortSignal): Promise<void>;
  diff(sessionId: string, signal: AbortSignal): Promise<WireItem[]>;
  permissions(signal: AbortSignal): Promise<Located>;
  reply(sessionId: string, requestId: string, decision: string, message: string | undefined, signal: AbortSignal): Promise<void>;
  forms(signal: AbortSignal): Promise<Located>;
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

interface Asked { readonly deviceId: string; readonly params: string[]; readonly query: URLSearchParams; readonly input: WireItem; readonly signal: AbortSignal; readonly presence?: string }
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
export const withinBound = <T>(signal: AbortSignal, ask: (signal: AbortSignal) => Promise<T>, ms = harnessListMs): Promise<T> => {
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(ms)]);
  return new Promise<T>((resolve, reject) => {
    const stopped = (): void => reject(bounded.reason);
    if (bounded.aborted) { stopped(); return; }
    bounded.addEventListener("abort", stopped, { once: true });
    ask(bounded).then(resolve, reject).finally(() => bounded.removeEventListener("abort", stopped));
  });
};

export const createPhoneWire = (options: PhoneWireOptions): PhoneWire => {
  const { database, presence, drivers } = options;
  const staged = new Map<string, string>();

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
    return settled([...harnesses, ...drivers.filter((driver) => connectOwn.has(driver.harness)).map((driver) => ask(driver, signal))]);
  };
  /** The same for a list the phone needs at once, with the shorter bound. */
  const fromEveryNow = <T>(ask: (driver: PhoneDriver, signal: AbortSignal) => Promise<T[]>, signal: AbortSignal): Promise<T[]> => fromEvery(ask, signal, harnessListMs);
  /** The driver for a session id. A session the phone has not seen yet is looked for once. */
  const driverOf = async (sessionId: string, signal: AbortSignal): Promise<PhoneDriver> => {
    const found = drivers.find((driver) => driver.owns(sessionId));
    if (found !== undefined) return found;
    await fromEvery((driver, bounded) => driver.sessions(bounded), signal);
    const later = drivers.find((driver) => driver.owns(sessionId));
    if (later === undefined) throw new PhoneRefusal(404, "phone_not_found", "That session is not on this Mac.");
    return later;
  };
  /** The project id for each folder, from the last list, so every harness's session in a folder shows under one project. */
  let folderIds = new Map<string, string>();
  /** One project per folder. The first harness to name a folder keeps its id; the newest time wins. `quick` leaves out a harness slow to answer, and so keeps the ids it had. */
  const projects = async (signal: AbortSignal, quick = false): Promise<WireItem[]> => {
    const byFolder = new Map<string, WireItem>();
    for (const project of await (quick ? fromEveryNow((driver, bounded) => driver.projects(bounded), signal) : fromEvery((driver, bounded) => driver.projects(bounded), signal))) {
      const known = byFolder.get(String(project.canonical));
      if (known === undefined) byFolder.set(String(project.canonical), project);
      else if (updated(project) > updated(known)) byFolder.set(String(project.canonical), { ...known, time: project.time });
    }
    if (!quick) folderIds = new Map([...byFolder].map(([folder, project]) => [folder, String(project.id)]));
    return [...byFolder.values()].sort((left, right) => updated(right) - updated(left));
  };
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
  /* The asks the phone shows at once: a stuck harness never holds them, and a program's ask, which Connect holds itself, is always there. */
  const permissions = async (signal: AbortSignal): Promise<Located> => fromEveryNow((driver, bounded) => driver.permissions(bounded), signal);
  const forms = async (signal: AbortSignal): Promise<Located> => fromEveryNow((driver, bounded) => driver.forms(bounded), signal);
  const opencode = (): PhoneDriver | undefined => drivers.find((candidate) => candidate.harness === "opencode");
  /** The project folder a request names. The phone reaches project folders only. */
  const projectFolder = async (query: URLSearchParams, signal: AbortSignal): Promise<string> => {
    const directory = await folderOf(query, signal);
    if (!(await projects(signal)).some((project) => project.canonical === directory)) throw new PhoneRefusal(403, "phone_not_allowed", "That folder is not a project on this Mac.");
    return directory;
  };
  /** The files a prompt mentions. Each must be a file: URL inside a project folder; pasted files and pictures wait for later. */
  const filesOf = async (value: unknown, signal: AbortSignal): Promise<PhoneFile[]> => {
    if (value === undefined) return [];
    if (!Array.isArray(value) || value.length > 64) throw bad("That message names too many files.");
    if (value.length === 0) return [];
    const folders = (await projects(signal)).map((project) => String(project.canonical));
    return value.map((file): PhoneFile => {
      if (!record(file) || !text(file.uri, 8192)) throw bad("That file is not one Connect can send on.");
      if (!file.uri.startsWith("file:")) throw bad("The phone cannot send attachments yet.");
      let path: string;
      try { path = fileURLToPath(new URL(file.uri)); } catch { throw bad("That file is not one Connect can send on."); }
      if (!folders.some((folder) => path === folder || path.startsWith(folder.endsWith(sep) ? folder : `${folder}${sep}`))) throw new PhoneRefusal(403, "phone_not_allowed", "That file is not in a project on this Mac.");
      return { url: file.uri, name: text(file.name, 512) ? file.name : path.slice(path.lastIndexOf(sep) + 1), path };
    });
  };
  const catalog = async (asked: Asked): Promise<PhoneCatalog> => {
    const driver = opencode() ?? drivers[0];
    if (driver === undefined) return { models: [], model: null, providers: [], agents: [] };
    // A harness late with its catalog is one the phone cannot use now, not a fault in Connect.
    return withinBound(asked.signal, async (bounded) => driver.catalog(await folderOf(asked.query, bounded), bounded), harnessReadMs)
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
  const frame = (type: string, data: WireItem, directory = ""): string => `data: ${JSON.stringify({ id: ascendingId("evt"), created: Date.now(), type, ...(directory === "" ? {} : { location: { directory } }), data })}\n\n`;
  const emit: PhoneEmit = (type, data, directory) => { const sent = frame(type, type === "session.created" ? placed(data) : data, directory); for (const listener of listeners) listener(sent); };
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
        const directory = await folderOf(query, signal);
        const project = (await projects(signal)).find((candidate) => candidate.canonical === directory);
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
    { method: "GET", path: /^\/api\/permission\/request$/, name: "permission.list", handle: async (asked) => located(asked, permissions(asked.signal).then((found) => found.map(({ item }) => item)), true) },
    { method: "GET", path: /^\/api\/form$/, name: "form.list", handle: async (asked) => located(asked, forms(asked.signal).then((found) => found.map(({ item }) => item)), true) },
    {
      method: "GET", path: /^\/api\/session$/, name: "session.list", handle: async ({ query, signal }) => {
        const parent = query.get("parentID");
        const directory = query.get("directory");
        const project = query.get("project");
        const search = query.get("search")?.toLowerCase();
        const archived = query.get("archived") === "true";
        const limit = Math.min(Math.max(Number(query.get("limit") ?? 100) || 100, 1), 1000);
        const kept = (await sessions(signal)).filter((session) => {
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
        const directory = record(location) && typeof location.directory === "string" ? location.directory : String((await projects(signal))[0]?.canonical ?? "");
        if (!(await projects(signal)).some((project) => project.canonical === directory)) throw new PhoneRefusal(403, "phone_not_allowed", "That folder is not a project on this Mac.");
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
        const items = await (await driverOf(params[0]!, signal)).messages(params[0]!, signal);
        const ordered = query.get("order") === "asc" ? items.reverse() : items;
        const limit = Math.min(Math.max(Number(query.get("limit") ?? 50) || 50, 1), 1000);
        const from = Math.max(Number(query.get("cursor") ?? 0) || 0, 0);
        return [200, { data: ordered.slice(from, from + limit), cursor: { previous: from > 0 ? String(Math.max(from - limit, 0)) : null, next: from + limit < ordered.length ? String(from + limit) : null } }];
      },
    },
    {
      method: "GET", path: sessionPath("/message/([^/]+)"), name: "session.message", handle: async ({ params, signal }) => {
        const found = (await (await driverOf(params[0]!, signal)).messages(params[0]!, signal)).find((item) => item.id === params[1]);
        if (found === undefined) throw new PhoneRefusal(404, "phone_not_found", "That message is not in this session.");
        return [200, { data: found }];
      },
    },
    {
      method: "POST", path: sessionPath("/prompt"), name: "session.prompt", handle: async ({ params, input, signal }) => {
        if (!text(input.text, 65_536)) throw bad("Write a message of up to 65536 characters.");
        const files = await filesOf(input.files, signal);
        const id = input.id ?? ascendingId("msg");
        if (typeof id !== "string" || !/^msg_[A-Za-z0-9]{1,64}$/.test(id)) throw bad("That message id is not one Connect can use.");
        const choice = choiceOf(input.metadata);
        await (await driverOf(params[0]!, signal)).prompt(params[0]!, id, input.text, choice, files, signal);
        const delivery = input.delivery === "queue" ? "queue" : "steer";
        return [200, { data: { id, sessionID: params[0], time: { created: Date.now() }, type: "user", payload: { text: input.text, files: Array.isArray(input.files) ? input.files : [], agents: [], metadata: record(input.metadata) ? input.metadata : {} }, delivery } }];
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
    ...["view", "agent", "model"].map((name): Route => ({ method: "POST", path: sessionPath(`/${name}`), name: `session.${name}`, handle: none })),
    { method: "GET", path: /^\/api\/experimental\/session\/[^/]+\/terminal$/, name: "session.terminal", handle: async () => [200, { data: [] }] },
    { method: "GET", path: sessionPath("/permission"), name: "session.permissions", handle: async ({ params, signal }) => [200, { data: (await permissions(signal)).map(({ item }) => item).filter((item) => item.sessionID === params[0]) }] },
    {
      method: "GET", path: sessionPath("/permission/([^/]+)"), name: "session.permission", handle: async ({ params, signal }) => {
        const found = (await permissions(signal)).find(({ item }) => item.sessionID === params[0] && item.id === params[1]);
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
        // Every yes, "always" too, needs a fresh passkey answer for exactly this request.
        if (decision !== "reject") {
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
    { method: "GET", path: sessionPath("/form"), name: "session.forms", handle: async ({ params, signal }) => [200, { data: (await forms(signal)).map(({ item }) => item).filter((item) => item.sessionID === params[0]) }] },
    {
      method: "GET", path: sessionPath("/form/([^/]+)"), name: "session.form", handle: async ({ params, signal }) => {
        const found = (await forms(signal)).find(({ item }) => item.sessionID === params[0] && item.id === params[1]);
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
      const action = { deviceId, operation: `${route.name}${answered === undefined ? "" : " with passkey"}`, target: `${method} ${path}`, body };
      recordPhoneAction(database, action, "asked");
      let input: WireItem = {};
      if (body.length > 0) {
        try { const parsed = JSON.parse(body.toString("utf8")) as unknown; if (!record(parsed)) throw new Error("shape"); input = parsed; } catch { answer(reply, action, 400, refusal("phone_bad_request", "That request is not one Connect can send on.")); return () => undefined; }
      }
      const stop = new AbortController();
      void route.handle({ deviceId, params, query: target.searchParams, input, signal: stop.signal, ...(answered === undefined ? {} : { presence: answered }) }).then(
        ([status, value]) => { if (!stop.signal.aborted) answer(reply, action, status, value); },
        (error: unknown) => {
          if (stop.signal.aborted) return;
          if (!(error instanceof PhoneRefusal)) { answer(reply, action, 502, refusal("agent_unavailable", "The agent on this Mac did not answer.")); return; }
          answer(reply, action, error.status, refusal(error.code, error.message));
        },
      );
      return () => stop.abort();
    },
    close: () => { following?.abort(); following = undefined; listeners.clear(); },
  };
};
