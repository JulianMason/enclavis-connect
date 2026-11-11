import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { roomWakeCapabilityV1, roomWakeLimitsV1, type JsonV1 } from "@enclavis/connect-sdk/contracts";
import type { RoomWakeProcessV1, RoomWakeRunV1 } from "../../../agent-access/channel-wake.js";
import type { EnclavisRoomWakeSnapshotV1, EnclavisRoomWakeV1 } from "../../../contracts/types.js";
import type { RemoteChannel } from "./remote-channel.js";

export interface RoomWakeLocalAgentV1 { readonly agentKey: string; readonly displayName: string; readonly version: string; readonly executablePath: string }
export interface RoomWakeOwner { snapshot(): EnclavisRoomWakeSnapshotV1; setEnabled(agentKey: string, enabled: boolean): Promise<boolean>; close(): void }
type WakeRecord = Omit<EnclavisRoomWakeV1, "status" | "requestedBy"> & { readonly wakeId: string; readonly agentKey: string; readonly requestedBy?: string; readonly status: EnclavisRoomWakeV1["status"] | "skipped"; readonly process?: RoomWakeProcessV1 };
type RunInput = { readonly agentId: string; readonly executablePath: string; readonly prompt: string; readonly cwd: string; readonly timeoutMs: number; readonly onOutput: (text: string) => void; readonly onStart: (started: RoomWakeProcessV1) => void; readonly signal: AbortSignal };

const object = (value: JsonV1 | undefined): value is { readonly [key: string]: JsonV1 } => value !== null && value !== undefined && !Array.isArray(value) && typeof value === "object";
const refusal = (value: JsonV1): string | undefined => object(value) && value.schema === "RemoteAuthorityErrorV1" ? String(value.message) : undefined;
const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms).unref());
const pollMs = 5_000;
const flushMs = 400;
const keepAliveMs = 30_000;
const keptWakes = 200;
const chunks = (text: string): string[] => {
  const parts: string[] = [];
  for (let start = 0; start < text.length;) {
    let end = Math.min(text.length, start + roomWakeLimitsV1.chunk);
    if (end < text.length && /[\uD800-\uDBFF]/.test(text[end - 1]!)) end -= 1;
    parts.push(text.slice(start, end)); start = end;
  }
  return parts;
};

/** Serves room wake offers for the owner's own detected agents over the signed in channel. */
export const createRoomWakeOwner = (options: { readonly channel: RemoteChannel; readonly accountReady: () => boolean; readonly installationIdentity: string; readonly root: string; readonly agents: () => Promise<readonly RoomWakeLocalAgentV1[]>; readonly run: (input: RunInput) => Promise<RoomWakeRunV1>; readonly stopOrphan: (orphan: RoomWakeProcessV1) => Promise<boolean> }): RoomWakeOwner => {
  const { channel, root } = options;
  const statePath = join(root, "state.json");
  const timeoutMs = Math.min(roomWakeLimitsV1.timeoutMs, Number(process.env.ENCLAVIS_CONNECT_ROOM_WAKE_TIMEOUT_MS) || roomWakeLimitsV1.timeoutMs);
  const state: { enabled: Record<string, boolean>; wakes: WakeRecord[] } = (() => {
    try { const value = JSON.parse(readFileSync(statePath, "utf8")) as { enabled?: unknown; wakes?: unknown }; return { enabled: typeof value.enabled === "object" && value.enabled !== null ? value.enabled as Record<string, boolean> : {}, wakes: Array.isArray(value.wakes) ? value.wakes as WakeRecord[] : [] }; }
    catch { return { enabled: {}, wakes: [] }; }
  })();
  const save = (): void => { mkdirSync(root, { recursive: true, mode: 0o700 }); const temporary = `${statePath}.${process.pid}.tmp`; writeFileSync(temporary, JSON.stringify(state), { mode: 0o600 }); renameSync(temporary, statePath); };
  const write = (next: WakeRecord): void => { state.wakes = [...state.wakes.filter((wake) => wake.wakeId !== next.wakeId), next].slice(-keptWakes); save(); };
  const recordFor = (wakeId: string): WakeRecord | undefined => state.wakes.find((wake) => wake.wakeId === wakeId);
  const enabled = (agentKey: string): boolean => state.enabled[agentKey] !== false;
  // A wake this Mac claimed and never settled is never run again; its process group is ended and it settles failed.
  const orphans = new Set(state.wakes.filter((wake) => wake.status === "claiming" || wake.status === "running").map((wake) => wake.wakeId));
  const orphansStopped = Promise.all(state.wakes.filter((wake) => orphans.has(wake.wakeId) && wake.process !== undefined).map(async (wake) => {
    const stopped = await options.stopOrphan(wake.process!).catch(() => false);
    console.error(JSON.stringify({ event: "room_wake_orphan", wakeId: wake.wakeId, pid: wake.process!.pid, stopped }));
  }));
  const running = new Map<string, AbortController>();
  const cancelled = new Set<string>();
  const runningWakes = new Map<string, AbortController>();
  let agents: readonly RoomWakeLocalAgentV1[] = [];
  let reported: string | undefined;
  let reportedKeys = new Set<string>();
  let lease: (() => void) | undefined;
  let closed = false;
  let serial: Promise<unknown> = Promise.resolve();
  const queue = <T>(work: () => Promise<T>): Promise<T> => { const next = serial.then(work, work); serial = next.catch(() => undefined); return next; };
  const nameOf = (agentKey: string): string => agents.find((agent) => agent.agentKey === agentKey)?.displayName ?? agentKey;

  const exchange = async (kind: "wake.claim" | "wake.output" | "wake.settle", payload: JsonV1): Promise<JsonV1> => {
    for (let attempt = 0; ; attempt += 1) {
      try { return await channel.request(kind, payload); }
      catch (error) { if (closed || attempt >= 20) throw error; await delay(2_000); }
    }
  };
  const report = (force = false): Promise<void> => queue(async () => {
    const payload = { schema: "RoomWakeAgentsReportV1", installationIdentity: options.installationIdentity, agents: agents.slice(0, roomWakeLimitsV1.agents).map((agent) => ({ agentKey: agent.agentKey, displayName: agent.displayName.slice(0, roomWakeLimitsV1.displayName), version: agent.version.slice(0, roomWakeLimitsV1.version), canWake: enabled(agent.agentKey) })) };
    const key = JSON.stringify(payload);
    if (!force && key === reported) return;
    const result = await channel.request("agents.report", payload);
    const code = refusal(result);
    if (code !== undefined) { console.error(JSON.stringify({ event: "room_wake_report_refused", code })); return; }
    reported = key; reportedKeys = new Set(payload.agents.filter((agent) => agent.canWake).map((agent) => agent.agentKey));
  });
  const settleOrphans = async (): Promise<void> => {
    await orphansStopped;
    for (const wakeId of [...orphans]) {
      const wake = recordFor(wakeId); if (wake === undefined) { orphans.delete(wakeId); continue; }
      const message = `${nameOf(wake.agentKey)} stopped when Enclavis Connect restarted on this Mac. Ask again.`;
      try { await channel.request("wake.settle", { schema: "RoomWakeSettleV1", wakeId, status: "failed", errorText: message }); }
      catch { return; }
      orphans.delete(wakeId); write({ ...wake, status: "failed", endedAt: new Date().toISOString(), message });
    }
  };
  const settle = async (wake: WakeRecord, status: "completed" | "failed" | "refused" | "cancelled", message?: string): Promise<void> => {
    let code: string | undefined;
    try { code = refusal(await exchange("wake.settle", { schema: "RoomWakeSettleV1", wakeId: wake.wakeId, status, ...(message === undefined ? {} : { errorText: message.slice(0, roomWakeLimitsV1.errorText) }) })); }
    catch { if (closed) return; code = "connection_lost"; }
    if (closed) return;
    if (code !== undefined && status !== "cancelled") console.error(JSON.stringify({ event: "room_wake_settle_refused", code }));
    write({ ...wake, status, endedAt: new Date().toISOString(), ...(message === undefined ? {} : { message }) });
  };

  const serve = async (wakeId: string, agentKey: string): Promise<void> => {
    let wake: WakeRecord = { wakeId, agentKey, status: "claiming", startedAt: new Date().toISOString() };
    write(wake);
    let job: JsonV1;
    try { job = await exchange("wake.claim", { schema: "RoomWakeClaimV1", wakeId }); }
    catch { if (!closed) orphans.add(wakeId); return; }
    if (refusal(job) !== undefined || !object(job) || job.schema !== "RoomWakeJobV1" || job.wakeId !== wakeId || typeof job.prompt !== "string" || !object(job.requestedBy)) { write({ ...wake, status: "skipped", endedAt: new Date().toISOString() }); return; }
    wake = { ...wake, requestedBy: String(job.requestedBy.displayName ?? "") };
    const agent = agents.find((candidate) => candidate.agentKey === agentKey);
    const name = nameOf(agentKey);
    if (agent === undefined) return settle(wake, "refused", `${name} is not available on this Mac.`);
    if (!enabled(agentKey)) return settle(wake, "refused", `Room wake is turned off for ${name} on this Mac.`);
    if (running.has(agentKey)) return settle(wake, "refused", `${name} on this Mac is busy with another request. Ask again when it finishes.`);
    if (job.prompt.length === 0 || job.prompt.length > roomWakeLimitsV1.prompt) return settle(wake, "refused", `The request is too long for ${name}.`);
    if (cancelled.delete(wakeId)) return settle(wake, "cancelled", "Stopped from the room.");
    const controller = new AbortController(); running.set(agentKey, controller); runningWakes.set(wakeId, controller);
    wake = { ...wake, status: "running" }; write(wake);
    const cwd = join(root, agentKey); mkdirSync(cwd, { recursive: true, mode: 0o700 });
    let seq = 0; let total = 0; let pending = ""; let lastSent = Date.now(); let sendFailure: string | undefined; let overflow = false;
    let outputs: Promise<void> = Promise.resolve();
    const send = (text: string): void => {
      const current = seq; seq += 1; lastSent = Date.now();
      outputs = outputs.then(async () => {
        if (sendFailure !== undefined) return;
        try { sendFailure = refusal(await exchange("wake.output", { schema: "RoomWakeOutputV1", wakeId, seq: current, text })); }
        catch { sendFailure = "connection_lost"; }
        if (sendFailure !== undefined) controller.abort();
      });
    };
    const flush = (): void => {
      if (pending.length > 0) { for (const part of chunks(pending)) send(part); pending = ""; }
      // Only new output renews the lease, so a silent agent sends an empty chunk.
      else if (Date.now() - lastSent >= keepAliveMs) send("");
    };
    const flusher = setInterval(flush, flushMs); flusher.unref();
    const result = await options.run({ agentId: agentKey, executablePath: agent.executablePath, prompt: job.prompt, cwd, timeoutMs, signal: controller.signal, onStart: (started) => { if (runningWakes.has(wakeId)) { wake = { ...wake, process: started }; write(wake); } }, onOutput: (text) => {
      if (overflow) return;
      if (total + text.length > roomWakeLimitsV1.output) { overflow = true; controller.abort(); return; }
      total += text.length; pending += text;
    } });
    clearInterval(flusher); flush(); await outputs;
    running.delete(agentKey); runningWakes.delete(wakeId);
    if (closed) return;
    if (cancelled.delete(wakeId)) return settle(wake, "cancelled", "Stopped from the room.");
    if (sendFailure !== undefined) return settle(wake, "failed", `${name} lost its link to the room before it finished. Ask again.`);
    if (overflow) return settle(wake, "failed", `${name} wrote more than a room message can hold and was stopped.`);
    if (result.status === "timed_out") return settle(wake, "failed", `${name} did not finish within ${timeoutMs < 90_000 ? `${Math.round(timeoutMs / 1000)} seconds` : `${Math.round(timeoutMs / 60_000)} minutes`} and was stopped.`);
    if (result.status === "stopped") return settle(wake, "failed", `${name} was stopped on this Mac.`);
    if (result.status === "failed") return settle(wake, "failed", `${name} stopped with an error${result.code === null ? "" : ` (exit code ${result.code})`}.`);
    if (total === 0) return settle(wake, "failed", `${name} finished without an answer.`);
    return settle(wake, "completed");
  };

  const tick = async (): Promise<void> => {
    if (closed) return;
    agents = await options.agents();
    if (!options.accountReady() || agents.length === 0) { lease?.(); lease = undefined; reported = undefined; reportedKeys = new Set(); return; }
    if (lease === undefined || channel.snapshot().state === "idle") { const previous = lease; lease = channel.acquireLease(); previous?.(); return; }
    if (channel.snapshot().state === "ready" && channel.negotiated(roomWakeCapabilityV1)) await report();
  };
  channel.onRoomWake({
    ready: () => { reported = undefined; void report(true).then(settleOrphans).catch(() => undefined); },
    offer: (payload) => {
      if (closed || !object(payload) || payload.schema !== "RoomWakeOfferV1" || typeof payload.wakeId !== "string" || typeof payload.agentKey !== "string") return;
      if (recordFor(payload.wakeId) !== undefined) return;
      void serve(payload.wakeId, payload.agentKey).catch((error: unknown) => console.error(JSON.stringify({ event: "room_wake_failed", message: error instanceof Error ? error.message : "unknown" })));
    },
    cancel: (payload) => {
      if (closed || !object(payload) || payload.schema !== "RoomWakeCancelV1" || typeof payload.wakeId !== "string") return;
      const wake = recordFor(payload.wakeId);
      if (wake === undefined || (wake.status !== "claiming" && wake.status !== "running")) return;
      cancelled.add(payload.wakeId); runningWakes.get(payload.wakeId)?.abort();
    },
  });
  const poller = setInterval(() => { void tick().catch(() => undefined); }, pollMs); poller.unref();
  void tick().catch(() => undefined);

  return {
    snapshot: () => {
      const live = options.accountReady() && channel.negotiated(roomWakeCapabilityV1);
      return { agents: agents.map((agent) => {
        const last = [...state.wakes].reverse().find((wake) => wake.agentKey === agent.agentKey && wake.status !== "skipped");
        return { agentKey: agent.agentKey, displayName: agent.displayName, enabled: enabled(agent.agentKey), online: live && reportedKeys.has(agent.agentKey), running: running.has(agent.agentKey), folder: join(root, agent.agentKey), ...(last === undefined ? {} : { lastWake: { requestedBy: last.requestedBy ?? "", status: last.status as EnclavisRoomWakeV1["status"], startedAt: last.startedAt, ...(last.endedAt === undefined ? {} : { endedAt: last.endedAt }), ...(last.message === undefined ? {} : { message: last.message }) } }) };
      }) };
    },
    setEnabled: async (agentKey, value) => {
      if (!agents.some((agent) => agent.agentKey === agentKey)) return false;
      state.enabled = { ...state.enabled, [agentKey]: value }; save();
      if (options.accountReady() && channel.negotiated(roomWakeCapabilityV1)) await report().catch(() => undefined);
      return true;
    },
    close: () => { closed = true; clearInterval(poller); for (const controller of running.values()) controller.abort(); lease?.(); lease = undefined; },
  };
};
