import { randomBytes } from "node:crypto";
import { realpathSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type { RoomWakeBindingV1 } from "@enclavis/connect-sdk/contracts";
import { attachmentUsable } from "../persistence/attachment-repair-store.js";
import { findLiveAttachment } from "../persistence/attachment-store.js";
import type { MemorySessionMode } from "../persistence/memory-store.js";
import { projectContaining } from "../persistence/project-store.js";
import { resumeBinding, type ResumeBinding, type ResumeLaunch } from "./resume-binding.js";

/**
 * The short lived credential an agent uses to reach this daemon.
 *
 * An attached agent never holds an upstream key. It holds one of these instead.
 * A grant lives as long as the Trust page's "A harness's pass to Connect lasts"
 * (five minutes unless the person changed it), exists only in this process, and
 * every one of them ends when connectd stops. An agent that keeps working asks
 * for another.
 */
/** How long a pass lasts until the person sets another length on the Trust page. */
export const grantLifetimeMs = 5 * 60_000;
const maximumLiveGrants = 256;
/**
 * How many launchers may hold a pass at once.
 *
 * Each one is an agent the owner started by hand, so a handful is a working
 * day. A bound means a launcher that never releases cannot fill this process.
 */
const maximumHeldGrants = 16;

export interface IssuedGrant {
  readonly token: string;
  readonly expires_at: string;
}

/**
 * A pass with no end time, ended by hand when its holder goes.
 *
 * There is no `expires_at` here because there is no time to give. This pass
 * lasts exactly as long as the thing holding it.
 */
export interface HeldGrant {
  readonly token: string;
  /**
   * For a launcher started inside a registered project: a second value that speaks for this pass
   * and carries its project. The harness's credential helper hands it over in place of the
   * attachment credential, so the project rides on what Connect issued and nothing a caller says.
   */
  readonly seat?: string;
  release(): void;
}

type LaunchAttachment = { readonly database: DatabaseSync; readonly generation: number; readonly projectFolder: string };

const currentResumeAttachment = (resume: ResumeBinding, { database, generation, projectFolder }: LaunchAttachment) => {
  try {
    if (realpathSync.native(resume.folder) !== resume.folder) return;
    const project = projectContaining(database, resume.folder);
    if (project?.projectId !== resume.projectId || project.folder !== projectFolder) return;
    const row = findLiveAttachment(database, resume.agent);
    if (!row || row.generation !== generation || row.modelCanary !== "pass" || !attachmentUsable(database, row)) return;
    const { attachmentId, credentialModelKey: model } = row;
    if (model && model.trim() === model) return { attachmentId, model };
  } catch { return undefined; }
};

// A replacement attachment or a later model selection cannot inherit this run.
const bindResumeModel = (resume: ResumeBinding, launch: LaunchAttachment) => {
  const bound = currentResumeAttachment(resume, launch);
  if (!bound) return;
  return () => {
    const current = currentResumeAttachment(resume, launch);
    if (current?.attachmentId === bound.attachmentId && current.model === bound.model) return bound.model;
  };
};

export interface GrantRegister {
  /**
   * A pass that ends after the pass lifetime, for one named agent.
   *
   * The name is required. A pass that names nobody cannot be taken back when
   * that agent is detached, so there is no caller allowed to ask for one.
   */
  issue(agentId: string): IssuedGrant;
  /**
   * A pass for an agent the launcher starts, living as long as that launcher.
   *
   * An agent started this way reads its pass once, from its environment, and
   * has no way to ask for another. A five minute pass would end its session
   * after five minutes of work. So this one is not measured in time at all: it
   * ends when the launcher holding it goes away, which is the same moment the
   * agent it started goes away. If the launcher is killed, the socket it held
   * closes, and the pass ends with it.
   */
  issueHeld(agentId: string, memory?: MemorySessionMode, projectId?: string, scope?: "launch" | "request" | "mailbox", launch?: ResumeLaunch & { readonly attachment?: LaunchAttachment }): HeldGrant;
  issueRoom(agentId: string, binding: RoomWakeBindingV1): HeldGrant | undefined;
  roomOf(token: string | undefined): RoomWakeBindingV1 | undefined;
  projectRuns(projectId: string): ReadonlyMap<string, string>;
  /**
   * The strictest Brain mode a live launcher pass gives this agent. Claude Code,
   * Codex and OpenCode call with their attachment credential, not the pass, so a
   * launch mode covers every session of that harness while the launcher runs.
   */
  launchedMemoryMode(agentId: string): MemorySessionMode | undefined;
  /** True while this token is one this daemon issued and has not expired. */
  holds(token: string | undefined): boolean;
  /** The project a live launcher pass, or its seat, was issued in. */
  projectOf(token: string | undefined): string | undefined;
  /** Noncredential identity shared only by a held project pass and its seat. */
  runOf(token: string | undefined): string | undefined;
  /** The native session explicitly requested by this live launch. Grants no access to history. */
  resumeOf(runId: string): ResumeBinding | undefined;
  /** The live launch attachment's verified model for an ordinary Claude resume. */
  resumeModelOf(runId: string): string | undefined;
  /** The attached agent a live token was issued for, when it is still live. */
  ownerOf(token: string | undefined): string | undefined;
  /** How much longer this token may be used, in milliseconds. Zero when it may not. */
  remainingMs(token: string | undefined): number;
  /** Ends this one grant, for work that is over and must not be continued. */
  revoke(token: string): void;
  /**
   * Ends every pass issued for one agent.
   *
   * Detaching an agent takes back the file Connect wrote. This takes back what
   * that file was for. Without it, an agent already running would keep reaching
   * this daemon on a pass issued before the owner detached it, which is not
   * what the owner asked for when they detached.
   */
  revokeFor(agentId: string): void;
  /** Ends every live grant at once, so nothing new starts while the daemon closes. */
  revokeAll(): void;
  /**
   * How many times passes for this agent have been taken back.
   *
   * A caller that must read something slow before it mints reads this first and
   * again just before minting. A number that moved means a detach finished
   * while it was reading, so the pass it was about to mint is one the owner has
   * already taken away.
   */
  timesRevoked(agentId: string): bigint;
  live(): number;
  /** How long a pass issued now lasts, as the Trust page says. */
  lifetimeMs(): number;
}

/**
 * Lifetime is measured on a clock that only counts forward.
 *
 * The wall clock can be moved, by the owner or by time synchronisation, and a
 * grant whose end is a wall clock reading would live longer the moment the
 * clock stepped back. The steady clock cannot be set, so five minutes stays
 * five minutes. The lifetime is read at each issue, so a change on the Trust
 * page applies to the next pass. The wall clock is used for one thing only: printing the time a
 * person reads.
 */
export const createGrantRegister = (elapsed: () => number = () => performance.now(), stamp: () => number = Date.now, lifetime: () => number = () => grantLifetimeMs, onRelease?: (runId: string) => void): GrantRegister => {
  // Insertion order is issue order, so the oldest one is the first one here.
  const grants = new Map<string, number>();
  // Kept apart from the timed ones because no clock applies to these.
  const held = new Set<string>();
  // How many times each agent's passes have been taken back, and how many times
  // every pass at once was. Counting is enough: no caller needs to know when,
  // only whether the number it read before still stands.
  const revocations = new Map<string, bigint>();
  // Counted without a ceiling: a count that stopped moving would let a detach
  // pass unseen, and that is the one thing this count is for.
  let sweeps = 0n;
  // Which agent each pass was issued for. A pass is here only while it is live,
  // in either of the two sets above, so this never grows past them.
  const owners = new Map<string, string>();
  // The Brain mode a launcher asked for, by held pass. Gone with the pass.
  const memoryModes = new Map<string, MemorySessionMode>();
  // The project a held pass was issued in, and the seat that speaks for that pass. Gone with the pass.
  const projects = new Map<string, { projectId: string; runId?: string; resume?: ResumeBinding; resumeModel?: () => string | undefined }>();
  const liveRun = (runId: string) => {
    for (const [token, project] of projects) {
      if (project.runId === runId && held.has(token)) return project;
    }
  };
  const seats = new Map<string, string>();
  // Room credentials never enter the agent, model, project or seat registers.
  const rooms = new Map<string, RoomWakeBindingV1>();
  const releaseRoom = (token: string) => {
    if (rooms.delete(token)) console.error(JSON.stringify({ event: "room_grant_revoked", active: rooms.size }));
  };
  const passOf = (token: string): string => seats.get(token) ?? token;
  const forget = (token: string): void => {
    releaseRoom(token);
    const run = projects.get(token)?.runId;
    projects.delete(token);
    memoryModes.delete(token);
    for (const [seat, pass] of seats) if (pass === token) seats.delete(seat);
    if (run) onRelease?.(run);
  };
  const sweep = (): void => {
    const at = elapsed();
    for (const [token, endsAt] of grants) if (endsAt <= at) { grants.delete(token); owners.delete(token); }
  };
  const left = (given: string | undefined): number => {
    if (given === undefined) return 0;
    const token = passOf(given);
    // A held pass has no end, so what it reports is not a lifetime: it is how
    // long a single call made on it may take. The pass itself outlives it.
    if (held.has(token)) return lifetime();
    const endsAt = grants.get(token);
    if (endsAt === undefined) return 0;
    const remaining = endsAt - elapsed();
    // An expired grant is removed on sight, so a stolen one cannot be replayed
    // later against a daemon that simply never swept.
    if (remaining <= 0) { grants.delete(token); owners.delete(token); return 0; }
    // Whole milliseconds, since a run's time limit must be a whole number.
    return Math.ceil(remaining);
  };
  return {
    issue: (agentId) => {
      sweep();
      // A helper an agent calls in a loop must not become a way to fill this
      // process. The oldest grant goes first, so the newest one still works.
      while (grants.size >= maximumLiveGrants) {
        const oldest = grants.keys().next();
        if (oldest.done === true) break;
        grants.delete(oldest.value);
        owners.delete(oldest.value);
      }
      const token = randomBytes(32).toString("base64url");
      const lasts = lifetime();
      grants.set(token, elapsed() + lasts);
      owners.set(token, agentId);
      return { token, expires_at: new Date(stamp() + lasts).toISOString() };
    },
    issueHeld: (agentId, memory, projectId, scope = "launch", launch) => {
      if (held.size >= maximumHeldGrants) throw new Error("connectd is holding as many launcher passes as it can");
      const token = randomBytes(32).toString("base64url");
      held.add(token);
      owners.set(token, agentId);
      if (memory !== undefined) memoryModes.set(token, memory);
      const seat = projectId === undefined ? undefined : randomBytes(32).toString("base64url");
      if (projectId !== undefined && seat !== undefined) {
        const ordinary = scope === "launch" && memory !== "private";
        const eligible = scope === "mailbox" || ordinary;
        const resume = ordinary && launch ? resumeBinding(agentId, projectId, launch) : undefined;
        const resumeModel = resume?.agent === "claude-code" && launch?.attachment ? bindResumeModel(resume, { ...launch.attachment }) : undefined;
        projects.set(token, { projectId, ...(eligible ? { runId: randomBytes(16).toString("hex") } : {}), ...(resume ? { resume } : {}), ...(resumeModel ? { resumeModel } : {}) });
        seats.set(seat, token);
      }
      return { token, ...(seat === undefined ? {} : { seat }), release: () => { held.delete(token); owners.delete(token); forget(token); } };
    },
    issueRoom(agentId, binding) {
      if (!binding || binding.agentId !== agentId || [agentId, binding.bindingId, binding.conversationId, binding.participantId]
        .some(value => typeof value !== "string" || !value || value.trim() !== value || value.includes("\0"))) return undefined;
      if (!/^[a-f0-9]{32}$/.test(binding.bindingId) || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(binding.participantId)) return undefined;
      if (rooms.size >= maximumHeldGrants || [...rooms.values()].some(active => active.bindingId === binding.bindingId)) return undefined;
      const token = randomBytes(32).toString("base64url");
      rooms.set(token, Object.freeze({ agentId, bindingId: binding.bindingId, conversationId: binding.conversationId, participantId: binding.participantId }));
      console.error(JSON.stringify({ event: "room_grant_issued", active: rooms.size }));
      return { token, release: () => releaseRoom(token) };
    },
    roomOf: token => token === undefined ? undefined : rooms.get(token),
    projectRuns: (projectId) => {
      const runs = new Map<string, string>();
      for (const [token, project] of projects) {
        const agent = owners.get(token);
        if (project.projectId === projectId && project.runId && agent && held.has(token)) runs.set(project.runId, agent);
      }
      return runs;
    },
    launchedMemoryMode: (agentId) => {
      let strictest: MemorySessionMode | undefined;
      for (const [token, mode] of memoryModes) {
        if (!held.has(token)) memoryModes.delete(token);
        else if (owners.get(token) === agentId && strictest !== "private") strictest = mode;
      }
      return strictest;
    },
    holds: (token) => left(token) > 0,
    ownerOf: (token) => {
      if (token === undefined) return undefined;
      left(token);
      return owners.get(passOf(token));
    },
    projectOf: (token) => token === undefined || left(token) === 0 ? undefined : projects.get(passOf(token))?.projectId,
    runOf: (token) => token === undefined || left(token) === 0 ? undefined : projects.get(passOf(token))?.runId,
    resumeOf: (runId) => liveRun(runId)?.resume,
    resumeModelOf: (runId) => liveRun(runId)?.resumeModel?.(),
    revoke: (token) => { const pass = passOf(token); grants.delete(pass); held.delete(pass); owners.delete(pass); forget(pass); },
    revokeFor: (agentId) => {
      for (const [token, room] of rooms) if (room.agentId === agentId) releaseRoom(token);
      revocations.set(agentId, (revocations.get(agentId) ?? 0n) + 1n);
      for (const [token, owner] of owners) if (owner === agentId) { grants.delete(token); held.delete(token); owners.delete(token); forget(token); }
    },
    revokeAll: () => { sweeps += 1n; grants.clear(); held.clear(); for (const token of rooms.keys()) releaseRoom(token); owners.clear(); memoryModes.clear(); for (const token of projects.keys()) forget(token); },
    timesRevoked: (agentId) => sweeps + (revocations.get(agentId) ?? 0n),
    remainingMs: left,
    live: () => { sweep(); return grants.size + held.size; },
    lifetimeMs: lifetime,
  };
};
