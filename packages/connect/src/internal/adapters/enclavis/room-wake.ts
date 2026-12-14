import { createHash, randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { inspectWake, releaseWake } from "./room-wake-project.js";
import { inspectPublication, publishLocal, publishSource, type Delivery } from "./room-wake-publish.js";
import { homedir } from "node:os";
import { join } from "node:path";
import { roomWakeBindingCapabilityV1, roomWakeCancelCapabilityV1, roomWakeCapabilityV1, roomWakeDeviceCapabilityV1, roomWakeLandedCapabilityV1, roomWakeLevelsCapabilityV1, roomWakeLimitsV1, roomWakeOutcomeCapabilityV1, roomWakeProjectCapabilityV1, roomWakeStageCapabilityV1, roomWakeWorksCapabilityV1, roomWakeDecideCapabilityV1, roomWakeDiffCapabilityV1, type JsonV1, type RoomWakeBindingV1, type RoomWakeDecidedV1, type RoomWakeOutcomeV1, type RoomWakeSettleProjectV1 } from "@enclavis/connect-sdk/contracts";
import type { RoomWakeProcessV1, RoomWakeRunV1, RoomWakeStageV1, RoomWakeWorksV1, RoomWakeWorkV1 } from "../../../agent-access/channel-wake.js";
import type { EnclavisRoomWakeLandingV1, EnclavisRoomWakeSnapshotV1, EnclavisRoomWakeV1 } from "../../../contracts/types.js";
import type { BackgroundClock } from "../../background-clock.js";
import type { RemoteChannel } from "./remote-channel.js";
import { createRoomWakeDecide, type RoomWakeAskV1, type RoomWakeDecideStoredV1 } from "./room-wake-decide.js";
import { accountIdPattern, allowsProposals, changeLevels, defaultLevels, lowerLevels, raisesLevels, readLevels, maxRules, readLower, reportedLevels, resolveLevels, roomWakeLowerIdPattern, roomWakeStateVersion, teammatesNeedChoice, workOrder, type RoomWakeAgentLevelsV1 } from "./room-wake-levels.js";
import { commitMessage, decideProposal, finishCheckout, landChange, linkedRef, linkFolder, prepareCheckout, roomWakeProjectId, sweepCheckouts, undoLanding, type RoomWakeChangeV1, type RoomWakeCheckoutV1, type RoomWakeLinkV1, type RoomWakeProposalV1 } from "./room-wake-project.js";

export interface RoomWakeLocalAgentV1 { readonly agentKey: string; readonly displayName: string; readonly version: string; readonly executablePath: string }
export interface RoomWakeOwner { snapshot(): EnclavisRoomWakeSnapshotV1; publication(branch: string, review?: string): EnclavisRoomWakeSnapshotV1["publication"]; change(change: RoomWakeChangeV1, window: boolean): Promise<string | undefined>; close(): void }
type WakeRecord = Omit<EnclavisRoomWakeV1, "status" | "requestedBy"> & { readonly wakeId: string; readonly agentKey: string; readonly requestedBy?: string; readonly requesterAccount?: string; readonly status: EnclavisRoomWakeV1["status"] | "skipped"; readonly process?: RoomWakeProcessV1; readonly checkout?: RoomWakeCheckoutV1; readonly pendingProposal?: PendingProposal; readonly abandonedLanding?: Effect };
type Outcome = Pick<RoomWakeOutcomeV1, "wakeId" | "decision" | "filesChanged"> & { readonly attempts: number; readonly queuedAt?: string };
type RoomBase = Pick<RoomWakeProposalV1, "branch" | "resultCommit"> & {
  readonly previous?: RoomBase; readonly accepted?: Origin;
  delivery?: Delivery;
};
type ProjectLink = { readonly name: string; readonly folder: string; readonly generation?: string; readonly bases?: Record<string, RoomBase> };
type PendingProposal = RoomWakeProposalV1 & { readonly origin?: { readonly roomKey?: string; readonly principal: string; readonly folder: string; readonly generation?: string; readonly prior?: string; readonly ref?: string; readonly fingerprint?: string; readonly draft?: EnclavisRoomWakeLandingV1 } };
type Origin = NonNullable<PendingProposal["origin"]>;
type Effect = { origin: Origin; parent?: string; tree?: string } & (
  { kind: "accept"; item: PendingProposal } | { kind: "land"; item: EnclavisRoomWakeLandingV1 } | { kind: "undo"; item: EnclavisRoomWakeLandingV1 }
);
type RunInput = { readonly agentId: string; readonly roomBinding?: RoomWakeBindingV1; readonly executablePath: string; readonly prompt: string; readonly cwd: string; readonly repo: boolean; readonly work: RoomWakeWorkV1; readonly own: boolean; readonly timeoutMs: number; readonly onOutput: (text: string) => void; readonly onStart: (started: RoomWakeProcessV1) => void; readonly onStage: (stage: RoomWakeStageV1) => void; readonly signal: AbortSignal };

const object = (value: JsonV1 | undefined): value is { readonly [key: string]: JsonV1 } => value !== null && value !== undefined && !Array.isArray(value) && typeof value === "object";
const refusal = (value: JsonV1): string | undefined => object(value) && value.schema === "RemoteAuthorityErrorV1" ? String(value.message) : undefined;
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());
const pollMs = 5_000;
const flushMs = 400;
const keepAliveMs = 30_000;
const keptWakes = 200;
const outcomeAttempts = 20;
const outcomeMaxAgeMs = 7 * 24 * 60 * 60 * 1000;
/** Enclavis keeps one lower in flight per harness and waits 15 seconds for its ack, so an honest server stays far below these. */
const maxLowerAcks = 8;
const lowerAckMs = 15_000;
const stageGapMs = 1_000;
const stageTimeoutMs = 5_000;
const recentLowerIds = 64;
// Below full access the agent skips the owner's settings, so a sign in kept only there is not seen.
const signedOutSay = (agentKey: string, name: string): string => `${name} could not sign in at this level on this Mac. The owner can ${agentKey === "codex" ? "sign in to Codex itself" : "set the key in the environment Enclavis Connect starts with"}, or give it full access.`;
const chunks = (text: string): string[] => {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + roomWakeLimitsV1.chunk);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    parts.push(text.slice(start, end)); start = end;
  }
  return parts;
};
// A path in prose ends at one of these, unless it is quoted or the longer path is on disk.
const pathEnd = "\\s'\"`<>()\\[\\]{},;";
const quotes = "'\"`";
const piece = new RegExp(`^ +[^${pathEnd}]+`);
const real = (path: string): string => { try { return realpathSync(path); } catch { return path; } };
/** Keeps local paths out of room text: a Project folder becomes its name, a path under it becomes relative, and any other path under the home folder becomes its last part. */
const roomPaths = (folders: readonly (readonly [folder: string, name: string])[]) => {
  const projects = new Map(folders.flatMap(([folder, name]) => [[real(folder), name], [folder, name]] as const));
  const roots = [...new Set([...projects.keys(), real(homedir()), homedir()])].sort((left, right) => right.length - left.length);
  const literal = roots.map((root) => root.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|");
  // A folder ends at a slash, at an end mark, or at a full stop that ends the sentence.
  const pattern = new RegExp(`(${literal})(?=[/${pathEnd}]|[.:!?](?:[${pathEnd}]|$)|$)(/[^${pathEnd}]*)?`, "g");
  // A quoted path runs to its closing quote. A bare one takes the words after a space while the longer path, or a folder in it, is on disk.
  const find = (text: string): { start: number; end: number; root: string }[] => {
    const found: { start: number; end: number; root: string }[] = [];
    for (const match of text.matchAll(pattern)) {
      const start = match.index; let end = start + match[0].length;
      if (start < (found.at(-1)?.end ?? 0)) continue;
      const quote = text[start - 1] ?? "";
      // A quote not yet closed on its line runs to the end, so a streamed path waits for the rest.
      if (quote !== "" && quotes.includes(quote)) {
        const close = text.indexOf(quote, end); const line = text.indexOf("\n", end);
        if (close >= 0 && (line < 0 || close < line)) end = close; else if (close < 0 && line < 0) end = text.length;
      } else for (let reach = end, step = 0; step < 8; step += 1) {
        const next = piece.exec(text.slice(reach)); if (next === null) break;
        reach += next[0].length;
        const candidate = text.slice(start, reach).replace(/[.:!?]+$/, ""); const slash = candidate.lastIndexOf("/");
        if (existsSync(candidate) || slash > end - start && existsSync(candidate.slice(0, slash))) end = start + candidate.length;
      }
      found.push({ start, end, root: match[1]! });
    }
    return found;
  };
  const named = (root: string, rest: string): string => {
    const under = rest.slice(1);
    const name = projects.get(root);
    if (name !== undefined) return under.length > 0 ? under : name;
    return under.split("/").filter(Boolean).at(-1) ?? "the home folder";
  };
  // A path cut short is local too: one after an ellipsis, or one that starts inside a known folder. A repo path such as src/index.ts is neither.
  // ponytail: a repo path whose first two parts also appear inside a linked folder's path reads as cut short; match on more parts if that bites.
  const cut = (token: string): string => {
    const bare = token.replace(/[.:!?]+$/, ""); const ellipsis = /^(?:…|\.\.\.)/.exec(bare)?.[0] ?? "";
    const parts = bare.slice(ellipsis.length).replace(/^\/+/, "").split("/");
    if (ellipsis === "" && (bare.startsWith("/") || parts.length < 2 || !roots.some((root) => `${root}/`.includes(`${parts[0]}/${parts[1]}/`)))) return token;
    for (let size = parts.length; size > 0; size -= 1) {
      const root = roots.find((candidate) => projects.has(candidate) && candidate.endsWith(parts.slice(0, size).join("/")));
      if (root !== undefined) return named(root, `/${parts.slice(size).join("/")}`) + token.slice(bare.length);
    }
    return (parts.filter(Boolean).at(-1) ?? "the work folder") + token.slice(bare.length);
  };
  const token = new RegExp(`(?<![^${pathEnd}])[^${pathEnd}]*/[^${pathEnd}]*`, "g");
  return {
    scrub: (text: string): string => {
      let out = ""; let at = 0;
      for (const { start, end, root } of find(text)) { out += text.slice(at, start) + named(root, text.slice(start + root.length, end)); at = end; }
      return (out + text.slice(at)).replace(token, cut);
    },
    // A path can arrive split across outputs, so a tail that starts one, or a path not yet ended, waits for more text.
    held: (text: string): number => {
      let keep = 0;
      for (const root of roots) for (let size = Math.min(root.length, text.length); size > keep; size -= 1) if (root.startsWith(text.slice(-size))) { keep = size; break; }
      for (const { start, end } of find(text)) if (end === text.length) keep = Math.max(keep, end - start);
      const last = text.split(new RegExp(`[${pathEnd}]`)).at(-1) ?? "";
      if (/[/…]|\.\.$/.test(last)) keep = Math.max(keep, last.length);
      return keep;
    },
  };
};

/** Serves room wake offers for the owner's own detected agents over the signed in channel. */
export const createRoomWakeOwner = (options: { readonly clock: BackgroundClock; readonly channel: RemoteChannel; readonly accountReady: () => boolean; readonly principal: () => string | undefined; readonly installationIdentity: string; readonly root: string; readonly agents: () => Promise<readonly RoomWakeLocalAgentV1[]>; readonly run: (input: RunInput) => Promise<RoomWakeRunV1>; readonly works: (agentId: string, executablePath: string) => Promise<RoomWakeWorksV1>; readonly stopOrphan: (orphan: RoomWakeProcessV1) => Promise<boolean>; readonly deviceName: () => Promise<string | undefined>; readonly paused?: () => boolean; readonly removed?: (projectId: string) => string | undefined; readonly ask: RoomWakeAskV1 }): RoomWakeOwner => {
  const { channel, root } = options;
  const statePath = join(root, "state.json");
  const timeoutMs = Math.min(roomWakeLimitsV1.timeoutMs, Number(process.env.ENCLAVIS_CONNECT_ROOM_WAKE_TIMEOUT_MS) || roomWakeLimitsV1.timeoutMs);
  const state: { enabled: Record<string, boolean>; levels: Record<string, RoomWakeAgentLevelsV1>; links: Record<string, ProjectLink>; proposals: PendingProposal[]; wakes: WakeRecord[]; outcomes: Outcome[]; landings: EnclavisRoomWakeLandingV1[]; decides: RoomWakeDecideStoredV1[]; effects: Record<string, Effect>; origins: Record<string, Origin> } = (() => {
    const map = <T>(value: unknown): Record<string, T> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, T> : {};
    const list = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : [];
    if (!existsSync(statePath)) return { enabled: {}, levels: {}, links: {}, proposals: [], wakes: [], outcomes: [], landings: [], decides: [], effects: {}, origins: {} };
    const value = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    return { enabled: map(value.enabled), levels: readLevels(value), links: map(value.links), proposals: list(value.proposals), wakes: list(value.wakes), outcomes: list(value.outcomes), landings: list(value.landings), decides: list(value.decides), effects: map(value.effects), origins: map(value.origins) };
  })();
  let storageFailed = false;
  const save = (): void => {
    if (storageFailed) throw new Error("Room wake storage needs recovery");
    const temporary = `${statePath}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ version: roomWakeStateVersion, ...state }), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, statePath);
      const dir = openSync(root, "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch (error) { storageFailed = true; rmSync(temporary, { force: true }); throw error; }
  };
  // Only new work inherits the link generation. Never rewrite a saved effect's authority.
  const legacy = Object.entries(state.links).filter(([, link]) => link.generation === undefined);
  for (const [id, link] of legacy) state.links[id] = { ...link, generation: randomUUID() };
  if (legacy.length) save();
  // A decision report saved before the age limit existed starts its 7 days now, once.
  if (state.outcomes.some((item) => item.queuedAt === undefined)) { state.outcomes = state.outcomes.map((item) => ({ ...item, queuedAt: item.queuedAt ?? new Date().toISOString() })); save(); }
  const write = (next: WakeRecord): void => {
    const records = [...state.wakes.filter(wake => wake.wakeId !== next.wakeId), next];
    let remaining = keptWakes;
    const unresolved = new Set(Object.values(state.effects).map(effect => effect.item.wakeId));
    state.wakes = records.reverse().filter(wake => wake.status === "claiming" || wake.status === "running" || wake.pendingProposal || unresolved.has(wake.wakeId) || remaining-- > 0).reverse();
    save();
  };
  // An automatic accept queues the same report as the owner's Accept button.
  const queueOutcome = (wakeId: string, decision: Outcome["decision"], files: number): void => {
    if (state.outcomes.some(item => item.wakeId === wakeId && item.decision === decision)) return;
    state.outcomes = [...state.outcomes, { wakeId, decision, ...(decision === "accepted" ? { filesChanged: files } : {}), attempts: 0, queuedAt: new Date().toISOString() } satisfies Outcome].slice(-keptWakes);
  };
  const recordFor = (wakeId: string): WakeRecord | undefined => state.wakes.find((wake) => wake.wakeId === wakeId);
  const enabled = (agentKey: string): boolean => state.enabled[agentKey] !== false;
  const levelsOf = (agentKey: string): RoomWakeAgentLevelsV1 => state.levels[agentKey] ?? defaultLevels(agentKey);
  const works = new Map<string, RoomWakeWorksV1>();
  const worksOf = (agentKey: string, own: boolean): readonly RoomWakeWorkV1[] => works.get(agentKey)?.[own ? "own" : "teammates"] ?? ["read"];
  /** Teammates Connect has seen: whoever asked with an Account id, and every named rule. The signed in owner is never one. */
  const teammates = (): { readonly accountId: string; readonly name: string }[] => [...new Map([...Object.values(state.levels).flatMap((levels) => Object.values(levels.rules)).map((rule) => [rule.accountId, rule.name] as const), ...state.wakes.flatMap((wake) => wake.requesterAccount === undefined || !wake.requestedBy ? [] : [[wake.requesterAccount, wake.requestedBy] as const])])].flatMap(([accountId, name]) => accountId === options.principal() ? [] : [{ accountId, name }]);
  // A wake this Mac claimed and never settled is never run again; its process group is ended and it settles failed.
  const orphans = new Set(state.wakes.filter((wake) => wake.status === "claiming" || wake.status === "running").map((wake) => wake.wakeId));
  const orphansStopped = Promise.all(state.wakes.filter((wake) => orphans.has(wake.wakeId) && wake.process !== undefined).map(async (wake) => {
    const stopped = await options.stopOrphan(wake.process!).catch(() => false);
    console.error(JSON.stringify({ event: "room_wake_orphan", wakeId: wake.wakeId, pid: wake.process!.pid, stopped }));
  }));
  const linkOf = (projectId: string): RoomWakeLinkV1 | undefined => { const link = state.links[projectId]; return link === undefined ? undefined : { projectId, name: link.name, folder: link.folder }; };
  const retained = (id: string) => Object.values(state.effects).some(({ item }) => item.wakeId === id) || state.proposals.some(p => p.wakeId === id) || state.landings.some(l => l.wakeId === id);
  void sweepCheckouts(root, state.wakes.flatMap((wake) => orphans.has(wake.wakeId) && !retained(wake.wakeId) && wake.checkout?.mode === "ask" ? [wake.checkout] : []), Object.keys(state.links).flatMap((id) => linkOf(id) ?? []), orphansStopped);
  const running = new Map<string, AbortController>();
  const cancelled = new Set<string>();
  const runningWakes = new Map<string, AbortController>();
  const recheck = new WeakMap<AbortController, () => boolean>();
  const revokeChanged = () => {
    for (const controller of running.values()) {
      if (recheck.get(controller)?.() === false) controller.abort();
    }
  };
  let agents: readonly RoomWakeLocalAgentV1[] = [];
  let reported: string | undefined;
  let reportedKeys = new Set<string>();
  let device: string | undefined;
  let reportedDevice: string | undefined;
  let lease: (() => void) | undefined;
  let projects: { readonly projectId: string; readonly name: string }[] = [];
  let closed = false;
  let serial: Promise<unknown> = Promise.resolve();
  const queue = <T>(work: () => Promise<T>): Promise<T> => { const next = serial.then(work, work); serial = next.catch(() => undefined); return next; };
  // A server that opted in also hears which work levels the agent can do here, so it offers no level Connect would refuse.
  const withWorks = <T extends object>(agentKey: string, levels: T) => channel.negotiated(roomWakeWorksCapabilityV1) ? { ...levels, works: { teammates: worksOf(agentKey, false), own: worksOf(agentKey, true) } } : levels;
  // A report names at most maxRules teammate rules; a stored file past that is left out of the report rather than cut short.
  const reportLevels = (agentKey: string) => {
    const levels = levelsOf(agentKey);
    const fits = Object.keys(levels.rules).length <= maxRules;
    if (!fits) console.error(JSON.stringify({ event: "room_wake_levels_unreported", agentKey, reason: "too_many_rules", rules: Object.keys(levels.rules).length }));
    return fits ? withWorks(agentKey, reportedLevels(levels)) : undefined;
  };
  const nameOf = (agentKey: string): string => agents.find((agent) => agent.agentKey === agentKey)?.displayName ?? agentKey;

  const claims = new Map<string, number>();
  const uncertain = (wake: WakeRecord): void => {
    write({ ...wake, status: "effect_unknown", endedAt: new Date().toISOString(), message: "Connect could not confirm the outcome. Check the room and project before retrying." });
  };
  for (const effect of Object.values(state.effects)) {
    if (effect.kind !== "land" || recordFor(effect.item.wakeId)) continue;
    const { wakeId, agentKey, requestedBy, at } = effect.item;
    uncertain({ wakeId, agentKey, requestedBy, startedAt: at, status: "effect_unknown" });
  }
  const sendReport = async (force: boolean): Promise<void> => {
    const withProjects = channel.negotiated(roomWakeProjectCapabilityV1);
    const withDevice = channel.negotiated(roomWakeDeviceCapabilityV1) && device !== undefined;
    const withLevels = channel.negotiated(roomWakeLevelsCapabilityV1);
    const payload = { schema: "RoomWakeAgentsReportV1", installationIdentity: options.installationIdentity, agents: agents.slice(0, roomWakeLimitsV1.agents).map((agent) => ({ levels: withLevels ? reportLevels(agent.agentKey) : undefined, agent })).map(({ levels, agent }) => ({ agentKey: agent.agentKey, displayName: agent.displayName.slice(0, roomWakeLimitsV1.displayName), version: agent.version.slice(0, roomWakeLimitsV1.version), canWake: enabled(agent.agentKey), ...(withProjects ? { allowProposals: allowsProposals(levelsOf(agent.agentKey)) } : {}), ...(levels === undefined ? {} : { levels }) })), ...(withProjects ? { projectIds: Object.keys(state.links).slice(0, 200) } : {}), ...(withDevice ? { deviceName: device } : {}) };
    const key = JSON.stringify(payload);
    if (!force && key === reported) return;
    const result = await channel.request("agents.report", payload, undefined, true);
    const code = refusal(result);
    if (code !== undefined) { console.error(JSON.stringify({ event: "room_wake_report_refused", code })); return; }
    reported = key; reportedDevice = withDevice ? device : undefined; reportedKeys = new Set(payload.agents.filter((agent) => agent.canWake).map((agent) => agent.agentKey));
  };
  const report = (force = false): Promise<void> => queue(() => sendReport(force));
  // Many changes in a row wait behind one report, which reads the state when it starts.
  let reportWaiting = false;
  const reportSoon = (): void => { if (reportWaiting) return; reportWaiting = true; void queue(() => { reportWaiting = false; return sendReport(false); }).catch(() => undefined); };
  const listProjects = async (): Promise<void> => {
    if (!channel.negotiated(roomWakeProjectCapabilityV1)) return;
    const result = await channel.request("projects.list", { schema: "RoomWakeProjectsListV1" });
    if (!object(result) || result.schema !== "RoomWakeProjectsV1" || !Array.isArray(result.projects)) return;
    projects = result.projects.flatMap((item) => object(item) && roomWakeProjectId(item.projectId) && typeof item.name === "string" ? [{ projectId: item.projectId, name: item.name }] : []);
    for (const project of projects) { const link = state.links[project.projectId]; if (link !== undefined && link.name !== project.name) state.links = { ...state.links, [project.projectId]: { ...link, name: project.name } }; }
  };
  const settleOrphans = async (): Promise<void> => {
    await orphansStopped;
    await serialize(reconcile);
    for (const wakeId of [...orphans]) {
      const wake = recordFor(wakeId); if (wake === undefined) { orphans.delete(wakeId); continue; }
      // A new socket cannot attest to a previous claimant's result.
      orphans.delete(wakeId); uncertain(wake);
    }
  };
  // The owner's decision on a proposal goes back once per wake. It waits on disk until Enclavis answers
  // it, is sent only to a server that asked for it, and a lost connection gets at most 20 tries.
  // A server that never asks for it would keep it forever, so it goes after 7 days, checked on every poll.
  const expireOutcomes = (): void => {
    const expired = state.outcomes.filter((item) => !(Date.now() - Date.parse(item.queuedAt ?? "") < outcomeMaxAgeMs));
    for (const item of expired) console.error(JSON.stringify({ event: "room_wake_outcome_expired", wakeId: item.wakeId, queuedAt: item.queuedAt }));
    if (expired.length > 0) { state.outcomes = state.outcomes.filter((item) => !expired.includes(item)); save(); }
  };
  const sendOutcomes = (): Promise<void> => queue(async () => {
    expireOutcomes();
    for (const item of [...state.outcomes]) {
      if (closed || !channel.negotiated(roomWakeOutcomeCapabilityV1)) return;
      let answer: JsonV1 | undefined;
      try { answer = await channel.request("wake.outcome", { schema: "RoomWakeOutcomeV1", wakeId: item.wakeId, decision: item.decision, ...(item.filesChanged === undefined ? {} : { filesChanged: item.filesChanged }) }, undefined, true); } catch { answer = undefined; }
      const code = answer === undefined ? undefined : refusal(answer);
      const acked = object(answer) && answer.schema === "RoomWakeOutcomeResultV1" && answer.wakeId === item.wakeId && answer.decision === item.decision;
      const attempts = item.attempts + 1;
      // On restart a receipt can precede the first complete report of installed agents.
      const early = code === "wake_not_proposal" || code === "wake_not_found";
      const done = acked || (code !== undefined && !early) || attempts >= outcomeAttempts;
      if (!acked) console.error(JSON.stringify({ event: "room_wake_outcome_unanswered", wakeId: item.wakeId, attempts, ...(code === undefined ? {} : { code }), dropped: done }));
      state.outcomes = state.outcomes.flatMap((other) => other !== item ? [other] : done ? [] : [{ ...other, attempts }]); save();
      if (!done) { if (early) setTimeout(() => void sendOutcomes().catch(() => undefined), pollMs).unref(); return; }
    }
  });

  const noLongerWaiting = "That proposal is no longer waiting.";
  const alreadyUndone = "That change was already undone or is no longer listed.";
  const askLines = (verb: string, agentKey: string, projectName: string, request: string | undefined, files: number | undefined): string[] => [`${verb} the change ${nameOf(agentKey)} made to ${projectName}`, ...(request ? [`\u201c${request}\u201d`] : []), ...(files === undefined ? [] : [`${files} ${files === 1 ? "file" : "files"} changed`])];
  // Answers go one at a time and in order, and only to a server that opted in.
  let decidedSent = Promise.resolve(true);
  const sendDecided = async (answer: RoomWakeDecidedV1): Promise<boolean> => {
    for (let attempt = 0; attempt < 20 && !closed; attempt += 1) {
      if (channel.negotiated(roomWakeDecideCapabilityV1)) {
        try {
          const ack = await channel.request("wake.decided", { ...answer }, undefined, true);
          if (object(ack) && ack.schema === answer.schema && ack.requestId === answer.requestId &&
              ack.wakeId === answer.wakeId && ack.decision === answer.decision && ack.status === answer.status) return true;
          if (refusal(ack) !== "wake_not_found") return false;
        } catch { if (closed) return false; }
      }
      await delay(2_000);
    }
    return false;
  };
  const decide = createRoomWakeDecide({
    send: (answer) => (decidedSent = decidedSent.then(() => sendDecided(answer))),
    ask: options.ask,
    stored: state.decides,
    store: (waiting) => { state.decides = waiting; save(); },
    apply: (change) => applyChange(change, true),
    target: (wakeId, decision) => {
      if (decision === "undo") {
        const landing = state.landings.find((item) => item.wakeId === wakeId);
        return landing === undefined || landing.undone !== undefined ? alreadyUndone : { change: { landingId: landing.landingId, undo: true }, lines: askLines("Undo", landing.agentKey, landing.projectName, landing.request, landing.filesChanged) };
      }
      const proposal = state.proposals.find((item) => item.wakeId === wakeId);
      return proposal === undefined ? noLongerWaiting : { change: { proposalId: proposal.proposalId, decision }, lines: askLines(decision === "accept" ? "Accept" : "Discard", proposal.agentKey, proposal.projectName, proposal.request, proposal.files.length) };
    },
  });

  const unknownEffect = "Connect could not verify a previous Git operation. Keep the original folder linked. Sign in as the original owner and restart Connect to recheck. If still blocked, inspect the branch and Git reflog before contacting support. Do not repeat the operation.";
  const bound = (id: string, origin: Origin): boolean => {
    const link = state.links[id];
    return !closed && !storageFailed && options.accountReady() && !options.paused?.() && options.removed?.(id) === undefined &&
      !!origin.principal && options.principal() === origin.principal && !!link && link.folder === origin.folder &&
      typeof origin.generation === "string" && origin.generation.length > 0 && link.generation === origin.generation;
  };
  const pendingAgent = new Set<RoomWakeChangeV1>();
  const guardFor = (effect: Effect, permitted: () => boolean) => {
    const id = effect.item.projectId;
    const allowed = () => bound(id, effect.origin) && permitted() && ![...pendingAgent].some(change =>
      ("folder" in change && change.projectId === id) || (effect.kind === "land" && "agentKey" in change && change.agentKey === effect.item.agentKey));
    return { allowed, dispatch(parent?: string, tree?: string) {
      if (!allowed()) throw new Error("Authority changed");
      state.effects[id] = { ...effect, parent, tree }; save();
    } };
  };
  // The ref/commit proof, history, continuation and decision become durable in one replacement.
  const finishEffect = (effect: Effect): void => {
    const { item, origin } = effect;
    const id = item.projectId;
    const link = state.links[id]!;
    const key = origin.roomKey;
    if (key) {
      const bases = { ...link.bases };
      const previous = bases[key];
      if (effect.kind === "undo") {
        if (previous?.previous) bases[key] = previous.previous;
        else delete bases[key];
      } else bases[key] = { branch: item.branch, resultCommit: item.resultCommit, previous,
        accepted: item.own && (effect.kind === "accept" || effect.item.result === "branch") ? origin : undefined };
      state.links[id] = { ...link, bases };
    }
    const landing = effect.kind === "land" ? effect.item : effect.kind === "accept" ? effect.item.origin?.draft : undefined;
    if (landing) {
      state.landings = [...state.landings, landing].slice(-keptWakes);
      state.origins[landing.landingId] = origin;
      for (const key of Object.keys(state.origins)) if (!state.landings.some(l => l.landingId === key)) delete state.origins[key];
    }
    if (effect.kind === "undo") {
      const undone = effect.item.result === "branch" ? "deleted" : "reverted";
      state.landings = state.landings.map(l => l.landingId === effect.item.landingId ? { ...l, undone } : l);
      if (origin.draft) queueOutcome(effect.item.wakeId, "undone", 0);
    } else if (effect.kind === "accept") {
      state.proposals = state.proposals.filter(p => p.proposalId !== effect.item.proposalId);
      if (item.wakeId) queueOutcome(item.wakeId, "accepted", effect.item.files.length);
    }
    delete state.effects[id];
    // The settlement writer persists a landing and its terminal wake together.
    if (effect.kind !== "land") save();
    if (effect.kind === "accept") void releaseWake(root, id, item.branch, item.resultCommit).catch(() => undefined);
    if (effect.kind === "accept") decide.decided(item.wakeId, "accept", { filesChanged: effect.item.files.length }, noLongerWaiting);
    if (effect.kind === "undo") decide.decided(item.wakeId, "undo", { undone: effect.item.result === "branch" ? "deleted" : "reverted" }, alreadyUndone);
  };
  const localProof = new Map<string, string>();
  const reconcile = async (): Promise<void> => {
    for (const effect of Object.values(state.effects)) {
      const { item, origin, parent, tree } = effect;
      if (!bound(item.projectId, origin)) continue;
      const tip = origin.roomKey ? state.links[item.projectId]?.bases?.[origin.roomKey] : undefined;
      if (origin.roomKey && (effect.kind === "undo" ? tip?.resultCommit !== item.resultCommit || tip.branch !== item.branch : tip?.resultCommit !== origin.prior)) continue;
      if (effect.kind === "undo" && (effect.item.result === "merged") !== !!parent) continue;
      const proof = await inspectWake(origin.folder, item.branch, item.resultCommit, effect.kind === "undo", origin.ref, parent, tree).catch(() => undefined);
      if (!bound(item.projectId, origin) || state.effects[item.projectId] !== effect) continue;
      // Local evidence is never a hosted acknowledgement. Only the owner may abandon this continuation.
      if (effect.kind === "land") {
        if (proof) localProof.set(effect.item.landingId, proof);
        else localProof.delete(effect.item.landingId);
        continue;
      }
      if (!proof) continue;
      finishEffect(effect);
    }
  };
  const serve = async (wakeId: string, agentKey: string): Promise<void> => {
    const socket = channel.snapshot().socketGeneration;
    if (!channel.roomLive(socket)) return;
    claims.set(wakeId, socket);
    const live = () => !closed && claims.get(wakeId) === socket && channel.roomLive(socket);
    const exchange = async (kind: "wake.claim" | "wake.output" | "wake.settle", payload: JsonV1) => {
      if (!live()) throw new Error("Room claim ended");
      const reply = await channel.request(kind, payload, undefined, true, socket);
      if (!live()) throw new Error("Room claim ended");
      return reply;
    };
    const settle = async (record: WakeRecord, status: "completed" | "failed" | "refused" | "cancelled", message?: string, project?: RoomWakeSettleProjectV1, confirm?: () => boolean): Promise<void> => {
      if (status === "refused" && cancelled.has(wakeId)) { status = "cancelled"; message = "Stopped from the room."; }
      const ack = await exchange("wake.settle", { schema: "RoomWakeSettleV1", wakeId, status, ...(message === undefined ? {} : { errorText: message.slice(0, roomWakeLimitsV1.errorText) }), ...(project ? { project: { ...project } } : {}) }).catch(() => undefined);
      if (closed) return;
      if (!live() || !object(ack) || ack.schema !== "RoomWakeSettleResultV1" || ack.wakeId !== wakeId || ack.status !== status ||
          (status === "completed" && cancelled.has(wakeId)) || (confirm && !confirm())) return uncertain(record);
      const { pendingProposal: _pending, ...settled } = record;
      write({ ...settled, status, endedAt: new Date().toISOString(), ...(message === undefined ? {} : { message }) });
    };
    let wake: WakeRecord = { wakeId, agentKey, status: "claiming", startedAt: new Date().toISOString() };
    write(wake);
    let job: JsonV1;
    try { job = await exchange("wake.claim", { schema: "RoomWakeClaimV1", wakeId }); }
    catch { if (!closed) uncertain(wake); return; }
    if (refusal(job) !== undefined || !object(job) || job.schema !== "RoomWakeJobV1" || job.wakeId !== wakeId || typeof job.prompt !== "string" || !object(job.requestedBy)) { write({ ...wake, status: "skipped", endedAt: new Date().toISOString() }); return; }
    // The Account id comes only from the claim's requester; nothing else in the job can name a level.
    const accountId = typeof job.requestedBy.accountId === "string" && accountIdPattern.test(job.requestedBy.accountId) ? job.requestedBy.accountId : undefined;
    // Own unlocks the owner's own config, so only the signed in owner's Account id makes it; a missing id is a teammate.
    const own = accountId !== undefined && accountId === options.principal();
    wake = { ...wake, requestedBy: String(job.requestedBy.displayName ?? ""), ...(accountId === undefined || own ? {} : { requesterAccount: accountId }) };
    const agent = agents.find((candidate) => candidate.agentKey === agentKey);
    const name = nameOf(agentKey);
    if (options.paused?.() === true) return settle(wake, "refused", "Connect is paused.");
    if (agent === undefined) return settle(wake, "refused", `${name} is not available on this Mac.`);
    if (!enabled(agentKey)) return settle(wake, "refused", `Room wake is turned off for ${name} on this Mac.`);
    if (running.has(agentKey)) return settle(wake, "refused", `${name} on this Mac is busy with another request. Ask again when it finishes.`);
    if (job.prompt.length === 0 || job.prompt.length > roomWakeLimitsV1.prompt) return settle(wake, "refused", `The request is too long for ${name}.`);
    if (cancelled.delete(wakeId)) return settle(wake, "cancelled", "Stopped from the room.");
    const plan = job.project;
    let roomBinding: RoomWakeBindingV1 | undefined;
    if (job.roomBinding !== undefined) {
      const binding = job.roomBinding;
      if (!channel.negotiated(roomWakeBindingCapabilityV1) || !channel.negotiated(roomWakeCancelCapabilityV1) ||
          !channel.negotiated(roomWakeProjectCapabilityV1) || !object(plan) || !accountId ||
          !object(binding) || Object.keys(binding).length !== 4 || job.agentKey !== agentKey ||
          binding.agentId !== agentKey || typeof binding.conversationId !== "string" ||
          !accountIdPattern.test(binding.conversationId) || binding.conversationId !== job.conversationId ||
          typeof binding.bindingId !== "string" || !/^[a-f0-9]{32}$/.test(binding.bindingId) ||
          typeof binding.participantId !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(binding.participantId)) {
        return settle(wake, "refused", "The room could not verify this participant.");
      }
      roomBinding = { agentId: agentKey, conversationId: binding.conversationId, participantId: binding.participantId, bindingId: binding.bindingId };
    }
    let link: RoomWakeLinkV1 | undefined;
    if (plan !== undefined) {
      if (!object(plan) || (plan.mode !== "act" && plan.mode !== "propose" && plan.mode !== "ask") || !roomWakeProjectId(plan.projectId) || typeof plan.displayName !== "string") return settle(wake, "refused", `The room asked ${name} for a Project this Mac cannot read.`);
      link = linkOf(plan.projectId);
      const removed = options.removed?.(plan.projectId);
      if (removed !== undefined) return settle(wake, "refused", `${removed} was removed.`);
      if (link === undefined) return settle(wake, "refused", `${plan.displayName} is not linked to a folder on this Mac. Link it in Enclavis Connect, then ask again.`);
    }
    const effective = () => resolveLevels(levelsOf(agentKey), worksOf(agentKey, own), object(plan) && (plan.mode === "act" || plan.mode === "propose") ? plan.mode : undefined, accountId, own);
    const level = effective();
    if (!own && level.rule === undefined && teammatesNeedChoice(agentKey, levelsOf(agentKey))) return settle(wake, "refused", `The owner has not turned ${name} on for teammates on this Mac.`);
    // Own requests that should wait are worked on in Connect's copy, like a teammate's, so nothing reaches the folder first.
    const mode = level.work === "read" ? "ask" : "propose";
    const principal = options.principal();
    const generation = link && state.links[link.projectId]?.generation;
    const controller = new AbortController(); running.set(agentKey, controller); runningWakes.set(wakeId, controller);
    const ref = link ? await linkedRef(link.folder).catch(() => undefined) : undefined;
    const roomKey = own && link && ref && typeof job.conversationId === "string" && job.conversationId
      ? createHash("sha256").update(JSON.stringify([accountId, link.projectId, link.folder, ref, job.conversationId])).digest("hex") : undefined;
    const base = link && roomKey ? state.links[link.projectId]?.bases?.[roomKey] : undefined;
    const fingerprint = roomKey && link && mode === "propose" ? await publishSource(link.folder).then(source => source.fingerprint, () => undefined) : undefined;
    const origin = link && principal ? { principal, folder: link.folder, generation, roomKey, ref, prior: base?.resultCommit, fingerprint } : undefined;
    const authorized = () => {
      const now = effective();
      return live() && !storageFailed && !cancelled.has(wakeId) && !controller.signal.aborted && enabled(agentKey) && !options.paused?.() && options.accountReady() &&
        principal === options.principal() && now.work === level.work && now.finish === level.finish && (own || now.rule !== undefined || !teammatesNeedChoice(agentKey, levelsOf(agentKey))) &&
        (!link || (!!origin && bound(link.projectId, origin) && (!base?.accepted || bound(link.projectId, base.accepted)) &&
          (!roomKey || state.links[link.projectId]?.bases?.[roomKey] === base)));
    };
    let checkout: RoomWakeCheckoutV1 | undefined;
    recheck.set(controller, authorized);
    if (link !== undefined) {
      if (state.effects[link.projectId] || !authorized() || !ref || (own && !roomKey)) {
        running.delete(agentKey); runningWakes.delete(wakeId);
        return settle(wake, "refused", state.effects[link.projectId] ? unknownEffect : "Connect needs current permission, a room and a checked out project branch to continue.");
      }
      try { checkout = await prepareCheckout(root, link, mode, wakeId, base, ref, authorized); }
      catch (error) {
        running.delete(agentKey); runningWakes.delete(wakeId);
        console.error(JSON.stringify({ event: "room_wake_checkout_failed", wakeId, message: error instanceof Error ? error.message : "git failed" }));
        return settle(wake, "refused", base ? `Connect could not verify the accepted branch for ${link.name}. Check the branch before continuing.` : `${name} could not get a copy of ${link.name} ready on this Mac. Ask again.`);
      }
    }
    if (!authorized() || (link && state.effects[link.projectId])) {
      running.delete(agentKey); runningWakes.delete(wakeId);
      if (checkout && link) await finishCheckout(checkout, link, false, "");
      return settle(wake, "refused", "Project or permission changed.");
    }
    wake = { ...wake, status: "running", ...(checkout === undefined ? {} : { checkout }) }; write(wake);
    const cwd = checkout?.worktree ?? join(root, agentKey); mkdirSync(cwd, { recursive: true, mode: 0o700 });
    // Every output passes here on its way to the room, so no local absolute path reaches it.
    const paths = roomPaths([[cwd, link?.name ?? "the work folder"], ...Object.values(state.links).map((linked) => [linked.folder, linked.name] as const)]);
    let seq = 0; let total = 0; let pending = ""; let lastSent = Date.now(); let sendFailure: string | undefined; let overflow = false;
    let outputs: Promise<void> = Promise.resolve();
    const send = (text: string): void => {
      const current = seq; seq += 1; lastSent = Date.now();
      outputs = outputs.then(async () => {
        if (sendFailure !== undefined || cancelled.has(wakeId)) return;
        try {
          const ack = await exchange("wake.output", { schema: "RoomWakeOutputV1", wakeId, seq: current, text });
          if (!object(ack) || ack.schema !== "RoomWakeOutputAckV1" || ack.wakeId !== wakeId || ack.seq !== current) sendFailure = "output_refused";
        }
        catch { sendFailure = "connection_lost"; }
        if (sendFailure !== undefined) controller.abort();
      });
    };
    const flush = (final = false): void => {
      const keep = final ? 0 : paths.held(pending);
      if (pending.length > keep) { for (const part of chunks(paths.scrub(pending.slice(0, pending.length - keep)))) send(part); pending = pending.slice(pending.length - keep); }
      // Only new output renews the lease, so a silent agent sends an empty chunk.
      else if (Date.now() - lastSent >= keepAliveMs) send("");
    };
    const flusher = setInterval(() => flush(), flushMs); flusher.unref();
    // A stage note goes only when the stage changes, at most one a second and one at a time. It never holds up or fails the wake.
    let stageSent: RoomWakeStageV1 | undefined; let stageNext: RoomWakeStageV1 | undefined; let stageAt = 0; let stageBusy = false; let stageTimer: NodeJS.Timeout | undefined;
    const sendStage = (): void => {
      stageTimer = undefined;
      if (stageBusy || stageNext === stageSent || !runningWakes.has(wakeId)) return;
      const wait = stageAt + stageGapMs - Date.now();
      if (wait > 0) { stageTimer = setTimeout(sendStage, wait); stageTimer.unref(); return; }
      stageSent = stageNext; stageAt = Date.now(); stageBusy = true;
      void channel.request("wake.stage", { schema: "RoomWakeStageV1", wakeId, stage: stageSent! }, stageTimeoutMs, true, socket).catch(() => undefined).finally(() => { stageBusy = false; if (stageTimer === undefined) sendStage(); });
    };
    const onStage = (stage: RoomWakeStageV1): void => { if (!channel.negotiated(roomWakeStageCapabilityV1)) return; stageNext = stage; if (stageTimer === undefined) sendStage(); };
    const result = await options.run({ agentId: agentKey, ...(roomBinding ? { roomBinding } : {}), executablePath: agent.executablePath, prompt: job.prompt, cwd, repo: checkout !== undefined, work: checkout === undefined ? "read" : level.work, own, timeoutMs, signal: controller.signal, onStage, onStart: (started) => { if (runningWakes.has(wakeId)) { wake = { ...wake, process: started }; write(wake); } }, onOutput: (text) => {
      if (overflow) return;
      if (total + text.length > roomWakeLimitsV1.output) { overflow = true; controller.abort(); return; }
      total += text.length; pending += text;
    } });
    clearInterval(flusher); clearTimeout(stageTimer); flush(true); await outputs;
    running.delete(agentKey); runningWakes.delete(wakeId);
    if (closed) return;
    if (result.status === "signed_out" && !own) wake = { ...wake, signedOut: true };
    const [status, message]: ["completed" | "failed" | "cancelled", string?] = cancelled.delete(wakeId) ? ["cancelled", "Stopped from the room."]
      : sendFailure !== undefined ? ["failed", `${name} lost its link to the room before it finished. Ask again.`]
      : overflow ? ["failed", `${name} wrote more than a room message can hold and was stopped.`]
      : result.status === "timed_out" ? ["failed", `${name} did not finish within ${timeoutMs < 90_000 ? `${Math.round(timeoutMs / 1000)} seconds` : `${Math.round(timeoutMs / 60_000)} minutes`} and was stopped.`]
      : result.status === "stopped" ? ["failed", `${name} was stopped on this Mac.`]
      : result.status === "signed_out" ? ["failed", own ? `${name} could not sign in on this Mac. Sign in to ${name} itself, then ask again.` : signedOutSay(agentKey, name)]
      : result.status === "failed" ? ["failed", `${name} stopped with an error${result.code === null ? "" : ` (exit code ${result.code})`}.`]
      : total === 0 ? ["failed", `${name} finished without an answer.`] : ["completed"];
    const firstLine = job.prompt.split("\n").map((line) => line.trim()).find((line) => line.length > 0) ?? "";
    const asked = firstLine.length > 160 ? `${firstLine.slice(0, 157)}...` : firstLine;
    if (checkout === undefined || link === undefined) return settle(wake, status, message);
    if (!live() && checkout.mode !== "ask") return uncertain(wake);
    const done = await finishCheckout(checkout, link, status === "completed", commitMessage(wake.requestedBy ?? "", link.name, job.prompt), authorized).catch(() => undefined);
    if (!live()) return uncertain(wake);
    if (status !== "completed") return settle(wake, status, message);
    if (done === undefined) return settle(wake, "failed", `${name} finished, but its changes to ${link.name} could not be saved.`);
    const resultCommit = done.settle.resultCommit;
    // A server that opted in also hears the change itself and the id Connect keeps it under, once that id is saved.
    const withDiff = (project: RoomWakeSettleProjectV1, id?: { readonly proposalId: string } | { readonly landingId: string }): RoomWakeSettleProjectV1 => channel.negotiated(roomWakeDiffCapabilityV1) ? { ...project, files: done.files.slice(0, 500), diff: done.diff, diffCut: done.diffCut, ...id } : project;
    if (resultCommit === null) return settle(wake, "completed", undefined, withDiff(done.settle));
    const by = wake.requestedBy || "a teammate";
    // An Enclavis that hears project.landed tells the room the change landed by itself; an older one only knows a proposal and its Accept.
    const tellsLanded = channel.negotiated(roomWakeLandedCapabilityV1);
    const project = link;
    const work = checkout;
    if (!origin || !authorized() || state.effects[project.projectId]) return settle(wake, "refused", "Permission or project changed before publication.");
    const draft: EnclavisRoomWakeLandingV1 = { landingId: randomUUID(), wakeId, agentKey, projectId: link.projectId, projectName: link.name, requestedBy: wake.requestedBy ?? "", ...(accountId === undefined ? {} : { accountId }), own: level.own, work: level.work, finish: level.finish, result: "branch", branch: work.branch, resultCommit, at: new Date().toISOString(), request: asked, filesChanged: done.files.length };
    const landed = level.finish === "ask" ? undefined
      : await serialize(async () => {
        if (!authorized() || state.effects[project.projectId]) return { failed: "The room or linked project changed during this request." };
        const guard = guardFor({ kind: "land", origin, item: draft }, authorized);
        const result = await landChange(root, project, { branch: work.branch, fromClone: true, merge: level.finish === "merge", message: `Merge room request from ${by} in ${project.name}`, expectedRef: ref, expectedCommit: resultCommit }, guard).catch(() => ({ failed: unknownEffect }));
        if ("failed" in result) return result;
        if (!authorized()) return { failed: unknownEffect };
        const item: EnclavisRoomWakeLandingV1 = { ...draft, ...result, result: result.mergeCommit ? "merged" : "branch" };
        return item;
      });
    let id: { readonly proposalId: string } | { readonly landingId: string };
    let proposal: PendingProposal | undefined;
    if (landed === undefined || "failed" in landed) {
      if (state.effects[project.projectId]) return uncertain(wake);
      if (!authorized()) return settle(wake, "refused", "Permission or project changed before publication.");
      if (landed !== undefined) console.error(JSON.stringify({ event: "room_wake_land_failed", wakeId, message: landed.failed }));
      id = { proposalId: randomUUID() };
      proposal = { proposalId: id.proposalId, agentKey, projectId: link.projectId, projectName: link.name, requestedBy: wake.requestedBy ?? "", branch: checkout.branch, startCommit: checkout.startCommit, resultCommit, files: done.files.slice(0, 500), diff: done.diff, createdAt: new Date().toISOString(), wakeId, request: asked, ...(level.own ? { own: true } : {}), origin: { ...origin, draft } };
    } else {
      const landing = landed;
      id = { landingId: landing.landingId };
      console.error(JSON.stringify({ event: "room_wake_landed", landingId: landing.landingId, wakeId, agentKey, projectId: link.projectId, requestedBy: landing.requestedBy, accountId: accountId ?? null, own: level.own, work: level.work, finish: level.finish, result: landing.result, branch: landing.branch, into: landing.into ?? null, fellBack: landing.fellBack ?? null }));
      if (tellsLanded) { if (landing.fellBack !== undefined) send(`\n\nIt was not merged because ${landing.fellBack}.`); }
      else send(landing.result === "merged" ? `\n\nMerged the change into ${landing.into} in ${link.name} automatically.` : `\n\nAdded the change to ${link.name} as a new branch automatically. ${landing.fellBack === undefined ? "Nothing was merged." : `It was not merged because ${landing.fellBack}.`}`);
    }
    await outputs;
    const told = tellsLanded && landed !== undefined && !("failed" in landed) && channel.negotiated(roomWakeLandedCapabilityV1);
    if (!authorized() || sendFailure) return uncertain(wake);
    // Keep an immutable local copy before exposing its ID to the host. Only the matching ack promotes it.
    if (proposal) {
      wake = { ...wake, pendingProposal: proposal };
      write(wake);
    }
    const legacyOutcome = !told && landed !== undefined && !("failed" in landed) && checkout.mode === "propose";
    await settle(wake, "completed", undefined, withDiff(told ? { ...done.settle, landed: { result: landed.mergeCommit === undefined ? "branch" as const : "merged" as const, into: landed.into ?? null } } : done.settle, id), () => {
      if (!authorized()) return false;
      const effect = state.effects[project.projectId];
      if (proposal && !effect) state.proposals = [...state.proposals, proposal];
      else if (landed && !("failed" in landed) && effect?.kind === "land" && effect.item.wakeId === wakeId) finishEffect({ kind: "land", origin, item: landed });
      else return false;
      if (legacyOutcome) queueOutcome(wakeId, "accepted", done.files.length);
      return true;
    });
    if (recordFor(wakeId)?.status !== "completed") return;
    if (!proposal) void releaseWake(root, project.projectId, work.branch, resultCommit).catch(() => undefined);
    // To an older Enclavis, an automatic accept tells the room exactly what a click on Accept would.
    if (legacyOutcome) void sendOutcomes().catch(() => undefined);
  };

  const tick = async (): Promise<void> => {
    if (closed) return;
    expireOutcomes();
    agents = await options.agents();
    for (const agent of agents) if (!works.has(agent.agentKey)) works.set(agent.agentKey, await options.works(agent.agentKey, agent.executablePath).catch(() => ({ teammates: ["read"], own: ["read"] }) as const));
    if (!options.accountReady() || agents.length === 0) { lease?.(); lease = undefined; reported = undefined; reportedDevice = undefined; reportedKeys = new Set(); return; }
    if (lease === undefined || channel.snapshot().state === "idle") { const previous = lease; lease = channel.acquireLease(); previous?.(); return; }
    if (channel.snapshot().state === "ready" && channel.negotiated(roomWakeCapabilityV1)) await report();
  };
  // Turning wake on, raising a level and linking a folder give a harness more reach, so they take the Connect window.
  // Pausing, lowering and unlinking stay open to every owner caller. A confirmation in the change is never the window.
  let changes = Promise.resolve();
  const serialize = <T>(action: () => Promise<T>): Promise<T> => {
    const next = changes.then(action);
    changes = next.then(() => undefined, () => undefined);
    return next;
  };
  const applyChange = (change: RoomWakeChangeV1, window: boolean): Promise<string | undefined> => {
    if ("agentKey" in change || "folder" in change) pendingAgent.add(change);
    return serialize(async () => {
      try { return await changeOne(change, window); } finally { pendingAgent.delete(change); }
    });
  };
  const candidates = () => Object.entries(state.links).flatMap(([projectId, link]) =>
    Object.entries(link.bases ?? {}).flatMap(([key, base]) => {
      const origin = base.accepted;
      if (!origin?.generation || !origin.ref || !origin.fingerprint || origin.roomKey !== key || !bound(projectId, origin) || state.effects[projectId]) return [];
      const target = { folder: origin.folder, ref: origin.ref, fingerprint: origin.fingerprint, branch: base.branch, resultCommit: base.resultCommit };
      return [{ projectId, base, target, origin }];
    }));
  let preview: { base: RoomBase; digest: string; until: number; view: NonNullable<EnclavisRoomWakeSnapshotV1["publication"]> } | undefined;
  const receipts = new Map<string, NonNullable<typeof preview>>();
  const publish = async (branch: string, review?: string) => {
    const matches = candidates().filter(item => item.base.branch === branch);
    const current = matches[0];
    if (!current || matches.length !== 1) return "Choose a current accepted branch from your own room.";
    const { projectId, base, target, origin } = current;
    const allowed = () => bound(projectId, origin) && !state.effects[projectId] && state.links[projectId]?.bases?.[origin.roomKey!] === base &&
      ![...pendingAgent].some(input => "folder" in input && input.projectId === projectId);
    const prior = preview; preview = undefined;
    for (const [key, value] of receipts) if (value.until <= Date.now()) receipts.delete(key);
    try {
      const view = await inspectPublication(target);
      let cursor: RoomBase | undefined = base;
      for (const sha of [...view.commits].reverse()) {
        if (!cursor?.accepted || cursor.resultCommit !== sha || cursor.accepted.fingerprint !== origin.fingerprint || cursor.accepted.roomKey !== origin.roomKey ||
          cursor.accepted.principal !== origin.principal || cursor.accepted.generation !== origin.generation) return "History includes a change outside this room continuation.";
        cursor = cursor.previous;
      }
      // Presence changes only on creation. Keep it in the preview, outside the durable identity.
      const { present, ...identity } = view;
      const digest = createHash("sha256").update(JSON.stringify([projectId, origin, identity])).digest("hex");
      if (!allowed() || (base.delivery && base.delivery.digest !== digest)) return "The project or destination changed.";
      if (base.delivery && !present) return "The destination branch is missing. Connect cannot repeat this publication.";
      if (!review) {
        preview = { base, digest, until: Date.now() + 300_000, view: { ...view, projectId, ...(view.destination.startsWith("/") ? { review: randomBytes(32).toString("hex") } : {}) } };
        return undefined;
      }
      if (prior?.base !== base || prior.until <= Date.now() || prior.digest !== digest || prior.view.present !== present || prior.view.review !== review) return "Review the destination and history again.";
      await publishLocal(target, view, () => allowed() && Date.now() < prior.until, base, digest, save);
      receipts.set(review, { ...prior, view: { ...prior.view, present: true, verifiedAt: base.delivery?.verifiedAt } });
      return undefined;
    } catch {
      if (base.delivery) return "Could not verify publication. Only read-only verification is available for this attempt.";
      return "Could not verify publication. Check the original branch, accepted history and trusted origin, then review again.";
    }
  };
  const changeOne = async (change: RoomWakeChangeV1, window: boolean): Promise<string | undefined> => {
    if ("abandonProposal" in change) {
      if (!window) return "connect_window_required";
      const wake = state.wakes.find(item => item.pendingProposal?.proposalId === change.abandonProposal);
      const proposal = wake?.pendingProposal;
      if (!wake || wake.status !== "effect_unknown" || claims.has(wake.wakeId) || !proposal?.origin ||
          proposal.resultCommit !== change.resultCommit || !bound(proposal.projectId, proposal.origin)) return unknownEffect;
      const origin = proposal.origin;
      const refused = await decideProposal(root, proposal, undefined, false, undefined, { allowed: () => bound(proposal.projectId, origin), dispatch() {} });
      if (refused) return refused;
      const { pendingProposal: _pending, ...resolved } = wake;
      write(resolved);
      return undefined;
    }
    if ("abandonLanding" in change) {
      if (!window) return "connect_window_required";
      const effect = Object.values(state.effects).find(e => e.kind === "land" && e.item.landingId === change.abandonLanding);
      if (effect?.kind !== "land") return unknownEffect;
      const { projectId, wakeId, resultCommit } = effect.item;
      const wake = recordFor(wakeId);
      if (resultCommit !== change.resultCommit || !bound(projectId, effect.origin) || claims.has(wakeId) || wake?.status !== "effect_unknown") return unknownEffect;
      // Neither confirm nor undo the Git operation. Invalidate continuation before allowing fresh work.
      const link = state.links[projectId]!;
      if (effect.origin.roomKey && link.bases) delete link.bases[effect.origin.roomKey];
      delete state.effects[projectId];
      localProof.delete(effect.item.landingId);
      write({ ...wake, abandonedLanding: effect });
      return undefined;
    }
    if ("publish" in change) return window ? publish(change.publish, change.review) : "connect_window_required";
    if ("projects" in change) { await listProjects().catch(() => undefined); return undefined; }
    if ("agentKey" in change) {
      if (!agents.some((agent) => agent.agentKey === change.agentKey)) return "That harness is not on this Mac.";
      const current = levelsOf(change.agentKey);
      if ("enabled" in change) {
        if (change.enabled && !enabled(change.agentKey) && !window) return "connect_window_required";
        state.enabled = { ...state.enabled, [change.agentKey]: change.enabled };
      } else {
        // The old switch: off makes every teammate read only, on gives teammates the agent's usual level.
        const work = "allowProposals" in change ? change.allowProposals ? defaultLevels(change.agentKey, true).teammates.work : "read" : undefined;
        const next = "allowProposals" in change ? { ...current, teammates: { ...current.teammates, work: work! }, ...(change.allowProposals ? { teammatesChosen: true as const } : { rules: Object.fromEntries(Object.entries(current.rules).map(([id, rule]) => [id, { ...rule, work: "read" as const }])) }) }
          : changeLevels(current, worksOf(change.agentKey, change.audience === "own"), nameOf(change.agentKey), change.audience, "remove" in change ? null : { work: change.work, finish: change.finish }, "confirmed" in change && change.confirmed === true, (id) => teammates().find((item) => item.accountId === id)?.name);
        if (typeof next === "string") return next;
        const chosen = "audience" in change && change.audience === "teammates";
        if ((raisesLevels(current, next) || chosen && current.teammatesChosen !== true) && !window) return "connect_window_required";
        state.levels = { ...state.levels, [change.agentKey]: chosen ? { ...next, teammatesChosen: true } : next };
      }
    } else if ("seen" in change) {
      state.landings = state.landings.map((item) => item.landingId === change.landingId ? { ...item, seen: true } : item);
    } else if ("landingId" in change) {
      const landing = state.landings.find((item) => item.landingId === change.landingId);
      if (landing === undefined || landing.undone !== undefined) return alreadyUndone;
      const link = linkOf(landing.projectId);
      if (link === undefined) return `${landing.projectName} is no longer linked to a folder on this Mac.`;
      if (state.effects[link.projectId]) return unknownEffect;
      const origin = state.origins[landing.landingId];
      if (!origin || !bound(link.projectId, origin)) return "The original owner or project link could not be verified.";
      const key = origin.roomKey;
      const tip = key && state.links[link.projectId]?.bases?.[key];
      if (key && (!tip || tip.branch !== landing.branch || tip.resultCommit !== landing.resultCommit || tip.previous?.resultCommit !== origin.prior)) return "Undo newer changes in this room first.";
      if (tip && tip.previous && !await inspectWake(link.folder, tip.previous.branch, tip.previous.resultCommit, false).catch(() => undefined)) return "The previous room branch could not be verified.";
      const effect: Effect = { kind: "undo", origin, item: landing };
      const undone = await undoLanding(link, landing, guardFor(effect, () => true)).catch(() => ({ refused: unknownEffect }));
      if ("refused" in undone) return undone.refused;
      if (!bound(link.projectId, origin)) return unknownEffect;
      finishEffect(effect);
      console.error(JSON.stringify({ event: "room_wake_landing_undone", landingId: landing.landingId, wakeId: landing.wakeId, undone: undone.undone }));
    } else if ("folder" in change) {
      if (change.folder !== null && !window) return "connect_window_required";
      if (state.wakes.some(wake => wake.pendingProposal?.projectId === change.projectId)) return "Review the interrupted proposal before changing this folder.";
      if (state.effects[change.projectId]) return unknownEffect;
      if (change.folder === null) { const { [change.projectId]: _removed, ...rest } = state.links; state.links = rest; }
      else {
        if (!projects.some((project) => project.projectId === change.projectId)) await listProjects().catch(() => undefined);
        const project = projects.find((candidate) => candidate.projectId === change.projectId);
        if (project === undefined) return options.accountReady() ? `No Project named ${change.projectId}. Projects you can open: ${projects.map((item) => item.name).join(", ") || "none"}.` : "That Project is not one your Enclavis account can open. Sign in, then try again.";
        const linked = await linkFolder(change.folder);
        if ("refused" in linked) return linked.refused;
        const prior = state.links[project.projectId];
        state.links = { ...state.links, [project.projectId]: prior?.folder === linked.root && prior.generation ? { ...prior, name: project.name } : { name: project.name, folder: linked.root, generation: randomUUID() } };
      }
    } else {
      const proposal = state.proposals.find((candidate) => candidate.proposalId === change.proposalId);
      if (proposal === undefined) return noLongerWaiting;
      const link = state.links[proposal.projectId];
      const origin = proposal.origin;
      const roomKey = origin?.roomKey;
      if (state.effects[proposal.projectId]) return unknownEffect;
      if (change.decision === "accept") {
        if (!link || !origin || !bound(proposal.projectId, origin)) return "The original project link could not be verified. Request a new change.";
        if (roomKey && link.bases?.[roomKey]?.resultCommit !== origin.prior) return "A newer change was accepted in this room. Ask for a revision on that version.";
        const effect: Effect = { kind: "accept", origin, item: proposal };
        const refused = await decideProposal(root, proposal, linkOf(proposal.projectId), true, origin.ref, guardFor(effect, () => !proposal.wakeId || !cancelled.has(proposal.wakeId)));
        if (refused) return state.effects[proposal.projectId] ? unknownEffect : refused;
        if (!bound(proposal.projectId, origin)) return unknownEffect;
        finishEffect(effect);
        void sendOutcomes().catch(() => undefined);
        return undefined;
      }
      const refused = await decideProposal(root, proposal, linkOf(proposal.projectId), false);
      if (refused !== undefined) return refused;
      state.proposals = state.proposals.filter((candidate) => candidate.proposalId !== proposal.proposalId);
      if (proposal.wakeId !== undefined) queueOutcome(proposal.wakeId, "discarded", proposal.files.length);
      decide.decided(proposal.wakeId, change.decision, {}, noLongerWaiting);
    }
    revokeChanged();
    save();
    void sendOutcomes().catch(() => undefined);
    if (options.accountReady() && channel.negotiated(roomWakeCapabilityV1)) await report().catch(() => undefined);
    return undefined;
  };
  // The owner's Enclavis account may lower a level or pause a harness, never raise, clear or unpause. A lower is decided and
  // stored in one step before anything goes to the server, so a pause holds before the next offer and the ack names what is stored.
  // Acks waiting on the server are capped: past the cap a lower is refused busy, and past twice the cap it gets no ack at all.
  let lowerAcks = 0;
  const recentLowers = new Set<string>();
  const lower = (payload: JsonV1): void => {
    const lowerId = object(payload) && typeof payload.lowerId === "string" && roomWakeLowerIdPattern.test(payload.lowerId) ? payload.lowerId : undefined;
    if (lowerId !== undefined && recentLowers.has(lowerId)) return;
    const input = lowerAcks >= maxLowerAcks ? undefined : readLower(payload);
    const agentKey = agents.find((agent) => agent.agentKey === input?.agentKey)?.agentKey;
    const before = agentKey === undefined ? undefined : levelsOf(agentKey);
    const next = input === undefined || before === undefined || agentKey === undefined ? undefined : lowerLevels(before, input, (id) => teammates().some((item) => item.accountId === id), worksOf(agentKey, input.audience === "own"));
    let reason = lowerAcks >= maxLowerAcks ? "busy" : input === undefined ? "malformed" : agentKey === undefined ? "unknown_agent" : typeof next === "string" ? next : undefined;
    let changed = false;
    if (reason === undefined && input !== undefined && agentKey !== undefined && before !== undefined && typeof next !== "string") {
      // The lower path already checked the level, so changeLevels only builds the stored shape here.
      const levels = next === undefined ? before : changeLevels(before, workOrder, nameOf(agentKey), input.audience, next, true, (id) => teammates().find((item) => item.accountId === id)?.name);
      if (typeof levels === "string") reason = "unsupported_level";
      else if (JSON.stringify(levels) !== JSON.stringify(before) || (input.pause && enabled(agentKey))) {
        const kept = { levels: state.levels, enabled: state.enabled };
        state.levels = { ...state.levels, [agentKey]: levels };
        if (input.pause) state.enabled = { ...state.enabled, [agentKey]: false };
        try { save(); changed = true; } catch { Object.assign(state, kept); reason = "not_saved"; }
        if (changed) revokeChanged();
      }
    }
    // A repeat of a lower already answered is dropped; one refused busy may come again with the same id.
    if (lowerId !== undefined && reason !== "busy") { recentLowers.add(lowerId); if (recentLowers.size > recentLowerIds) recentLowers.delete(recentLowers.values().next().value!); }
    const levels = reason === undefined && agentKey !== undefined ? withWorks(agentKey, reportedLevels(levelsOf(agentKey))) : undefined;
    console.error(JSON.stringify({ event: reason === undefined ? "room_wake_levels_lowered" : "room_wake_levels_lower_refused", source: "enclavis_account", lowerId: lowerId ?? null, agentKey: input?.agentKey ?? null, audience: input?.audience ?? null, work: input?.work ?? null, finish: input?.finish ?? null, pause: input?.pause ?? null, ...(reason === undefined ? { before: before === undefined ? null : reportedLevels(before), levels: levels ?? null, canWake: agentKey === undefined ? null : enabled(agentKey), stored: changed } : { reason }) }));
    // The server matches an answer by its lowerId, so a request without a readable one gets none.
    if (lowerId !== undefined && lowerAcks < maxLowerAcks * 2) {
      lowerAcks += 1;
      void channel.request("levels.ack", { schema: "RoomWakeLevelsAckV1", lowerId, ...(reason === undefined && levels !== undefined ? { status: "lowered", levels } : { status: "refused", reason: reason ?? "malformed" }) }, lowerAckMs, true).catch(() => undefined).finally(() => { lowerAcks -= 1; });
    }
    if (changed && options.accountReady() && channel.negotiated(roomWakeCapabilityV1)) reportSoon();
  };
  void serialize(reconcile).catch(() => undefined);
  channel.onRoomWake({
    lost: (generation) => {
      const active = [...claims.values()].filter(socket => socket === generation).length;
      if (active) console.error(JSON.stringify({ event: "room_channel_lost", active }));
      for (const [id, socket] of claims) if (socket === generation) {
        claims.delete(id);
        runningWakes.get(id)?.abort();
      }
    },
    ready: () => { reported = undefined; void options.deviceName().catch(() => undefined).then((name) => { device = name; }).then(listProjects).catch(() => undefined).then(() => report(true)).then(settleOrphans).catch(() => undefined).then(sendOutcomes).catch(() => undefined).then(() => { if (channel.negotiated(roomWakeDecideCapabilityV1)) decide.ready(); }); },
    offer: (payload) => {
      if (closed || !object(payload) || payload.schema !== "RoomWakeOfferV1" || typeof payload.wakeId !== "string" || typeof payload.agentKey !== "string") return;
      const { wakeId, agentKey } = payload;
      if (claims.has(wakeId) || recordFor(wakeId) !== undefined) return;
      void serve(wakeId, agentKey).catch(() => {
        const wake = recordFor(wakeId);
        if (!closed && wake) uncertain(wake);
      }).finally(() => {
        const controller = runningWakes.get(wakeId);
        controller?.abort();
        if (controller && running.get(agentKey) === controller) running.delete(agentKey);
        runningWakes.delete(wakeId); claims.delete(wakeId); cancelled.delete(wakeId);
      });
    },
    cancel: (payload) => {
      if (closed || !object(payload) || payload.schema !== "RoomWakeCancelV1" || typeof payload.wakeId !== "string") return;
      // A cancel that lands after the run already left a change waiting takes the change back too.
      const proposal = state.proposals.find((item) => item.wakeId === payload.wakeId);
      if (proposal !== undefined) {
        cancelled.add(payload.wakeId);
        void applyChange({ proposalId: proposal.proposalId, decision: "discard" }, false).catch(() => undefined);
      }
      const wake = recordFor(payload.wakeId);
      if (!runningWakes.has(payload.wakeId) && wake?.status !== "claiming" && wake?.status !== "running") return;
      cancelled.add(payload.wakeId); runningWakes.get(payload.wakeId)?.abort();
    },
    lower: (payload) => { if (!closed) lower(payload); },
    decide: (payload) => { if (!closed) decide.receive(payload); },
  });
  options.clock.every({ name: "room_wake_tick_failed", everyMs: pollMs, now: true, quiet: true, run: tick });

  return {
    snapshot: () => {
      const live = options.accountReady() && channel.negotiated(roomWakeCapabilityV1);
      const eligible = candidates();
      const interruptedProposals = state.wakes.flatMap(wake => {
        const p = wake.pendingProposal;
        if (wake.status !== "effect_unknown" || claims.has(wake.wakeId) || !p?.origin || !bound(p.projectId, p.origin)) return [];
        return [{ proposalId: p.proposalId, projectId: p.projectId, branch: p.branch, resultCommit: p.resultCommit }];
      });
      const interruptedLandings = Object.values(state.effects).flatMap(effect => {
        if (effect.kind !== "land") return [];
        const { landingId, projectId, wakeId, branch, resultCommit } = effect.item;
        if (!bound(projectId, effect.origin) || claims.has(wakeId) || recordFor(wakeId)?.status !== "effect_unknown") return [];
        return [{ landingId, projectId, branch, resultCommit, localProof: localProof.get(landingId) }];
      });
      const deliveries = eligible.map(({ projectId, base }) => ({ projectId, branch: base.branch, resultCommit: base.resultCommit,
        ...(base.delivery ? { verifiedAt: base.delivery.verifiedAt, destination: base.delivery.destination } : {}) }));
      return { ...(live && reportedDevice !== undefined ? { deviceName: reportedDevice } : {}), links: Object.keys(state.links).flatMap((id) => linkOf(id) ?? []), projects, proposals: state.proposals.map(({ origin: _origin, ...proposal }) => proposal), decides: decide.waiting().map((item) => { const projectName = (state.proposals.find((found) => found.wakeId === item.wakeId) ?? state.landings.find((found) => found.wakeId === item.wakeId))?.projectName; return projectName === undefined ? item : { ...item, projectName }; }), teammates: teammates(), landings: state.landings, agents: agents.map((agent) => {
        const levels = levelsOf(agent.agentKey);
        const last = [...state.wakes].reverse().find((wake) => wake.agentKey === agent.agentKey && wake.status !== "skipped");
        return { agentKey: agent.agentKey, displayName: agent.displayName, enabled: enabled(agent.agentKey), online: live && reportedKeys.has(agent.agentKey), running: running.has(agent.agentKey), folder: join(root, agent.agentKey), allowProposals: allowsProposals(levels), ...(teammatesNeedChoice(agent.agentKey, levels) ? { teammatesUnset: true as const } : {}), works: worksOf(agent.agentKey, false), ownWorks: worksOf(agent.agentKey, true), teammates: levels.teammates, own: levels.own, rules: Object.values(levels.rules), ...(last === undefined ? {} : { lastWake: { requestedBy: last.requestedBy ?? "", status: last.status as EnclavisRoomWakeV1["status"], startedAt: last.startedAt, ...(last.endedAt === undefined ? {} : { endedAt: last.endedAt }), ...(last.message === undefined ? {} : { message: last.message }), ...(last.signedOut === true ? { signedOut: true } : {}) } }) };
      }), deliveries, interruptedLandings, interruptedProposals };
    },
    publication: (branch, review) => {
      const result = review ? receipts.get(review) : preview;
      if (!result || result.view.branch !== branch || result.until <= Date.now() || (review && result.view.review !== review) || !candidates().some(item => item.base === result.base)) return;
      if (review) receipts.delete(review);
      return result.view;
    },
    change: applyChange,
    close: () => { closed = true; for (const controller of running.values()) controller.abort(); lease?.(); lease = undefined; },
  };
};
