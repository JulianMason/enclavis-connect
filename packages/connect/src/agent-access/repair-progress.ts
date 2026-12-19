/**
 * The steps of one repair, as they happen, for the Connect window to show.
 *
 * Every line here comes from the repair itself: a step is started, done or
 * failed only when the work it names was. Nothing is timed or made up. The
 * steps live in memory for the length of this start, which is as long as a
 * window can be waiting on one.
 */
import type { AgentResultV1, CanaryStopV1, RepairCauseV1, RepairDoctorV1, RepairFileV1, RepairProgressV1, RepairStepEventV1, RepairStepStateV1, RepairStepV1 } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";
import { changedFiles } from "./repair-diff.js";

export interface RepairSteps {
  start(step: RepairStepV1): void;
  done(step: RepairStepV1, say?: string, files?: readonly RepairFileV1[]): void;
  fail(step: RepairStepV1, say?: string, cause?: RepairCauseV1): void;
  skip(step: RepairStepV1): void;
  /** Fails every step still working, as when the work under them threw. */
  stop(): void;
  /** The repair has its answer: nothing more is added. */
  end(result?: AgentResultV1): void;
}

interface Repair { readonly beganMs: number; readonly events: RepairStepEventV1[]; readonly states: Map<RepairStepV1, RepairStepStateV1>; ended: boolean; doctor?: RepairDoctorV1 }

/** One repair whose own steps failed, as the doctor reads it. */
export interface FailedRepair { readonly agentId: string; readonly events: readonly RepairStepEventV1[]; readonly result: AgentResultV1 | undefined }
let doctor: ((repair: FailedRepair) => Promise<RepairDoctorV1 | undefined>) | undefined;
/** Who asks the owner's model about a repair whose own steps failed, or answers nothing for a cause Connect knows. With none, a failed repair just ends. */
export const setRepairDoctor = (next: typeof doctor): void => { doctor = next; };

const repairs = new Map<string, Repair>();
const listeners = new Set<() => void>();
const keptRepairs = 16;
const maxWaiting = 16;
const holdMs = 25_000;
const changed = (): void => { for (const listener of [...listeners]) listener(); };

/** The reporter for one repair. A step starts or is skipped once, and only a started step is done or failed. */
export const repairSteps = (planId: string, agentId: string): RepairSteps => {
  const repair: Repair = { beganMs: Date.now(), events: [], states: new Map(), ended: false };
  repairs.delete(planId);
  repairs.set(planId, repair);
  for (const [id, old] of repairs) if (repairs.size > keptRepairs && old.ended) repairs.delete(id);
  const add = (step: RepairStepV1, state: RepairStepStateV1, say?: string, files?: readonly RepairFileV1[], cause?: RepairCauseV1): void => {
    const now = repair.states.get(step);
    if (repair.ended || (state === "started" || state === "skipped" ? now !== undefined : now !== "started")) return;
    repair.states.set(step, state);
    repair.events.push({ step, state, atMs: Date.now() - repair.beganMs, ...(say === undefined ? {} : { say }), ...(files === undefined ? {} : { files }), ...(cause === undefined ? {} : { cause }) });
    changed();
  };
  const stop = (): void => { for (const [step, state] of repair.states) if (state === "started") add(step, "failed"); };
  return {
    start: (step) => add(step, "started"),
    done: (step, say, files) => add(step, "done", say, files),
    fail: (step, say, cause) => add(step, "failed", say, undefined, cause),
    skip: (step) => add(step, "skipped"),
    stop,
    end: (result) => {
      if (repair.ended) return;
      stop();
      repair.ended = true;
      const ask = doctor;
      if (ask !== undefined && result?.status !== "applied" && repair.events.some((event) => event.state === "failed")) {
        // A cause Connect knows asks no model, so the window does not wait on one.
        if (!repair.events.some((event) => event.cause !== undefined)) repair.doctor = { state: "thinking" };
        const said = (answer: RepairDoctorV1 | undefined): void => { if (answer === undefined) return; repair.doctor = answer; changed(); };
        void ask({ agentId, events: [...repair.events], result }).then(said, () => said({ state: "unavailable", why: "Connect could not ask your model." }));
      }
      changed();
    },
  };
};

/**
 * The steps of one repair, once there are more than `after` or the repair has
 * ended, or after a while with nothing new. A plan that has not begun its
 * repair yet is waited on too, since the window asks as soon as it confirms.
 */
export const readRepairProgress = async (planId: string, after: number): Promise<RepairProgressV1> => {
  // An ended repair whose doctor still asks is waited on, so the window hears the answer as soon as it comes.
  const ready = (): boolean => { const repair = repairs.get(planId); return repair !== undefined && (repair.ended && repair.doctor?.state !== "thinking" || repair.events.length > after); };
  if (!ready() && listeners.size < maxWaiting) {
    await new Promise<void>((resolve) => {
      const settle = (): void => { clearTimeout(timer); listeners.delete(listener); resolve(); };
      const listener = (): void => { if (ready()) settle(); };
      const timer = setTimeout(settle, holdMs);
      timer.unref();
      listeners.add(listener);
    });
  }
  const repair = repairs.get(planId);
  return { schema: "RepairProgressV1", planId, events: repair?.events ?? [], ended: repair?.ended ?? false, nowMs: repair === undefined ? 0 : Date.now() - repair.beganMs, ...(repair?.doctor === undefined ? {} : { doctor: repair.doctor }) };
};

/** The write step done, with each changed file and its change, every secret hidden. */
export const reportWrite = (steps: RepairSteps | undefined, adapter: AgentAdapter, installation: AgentInstallationV1, source: string | undefined, bytes: string | undefined, more?: string): void => {
  if (steps === undefined) return;
  let files: RepairFileV1[] | undefined;
  try { files = changedFiles(adapter, installation, source, bytes); } catch { files = undefined; }
  const count = files?.length ?? 1;
  const written = count === 1 ? "1 file written." : `${String(count)} files written.`;
  steps.done("write", more === undefined ? written : `${written} ${more}`, files);
};

/** The file read again after the tests: done when it still holds Connect's settings. */
export const reportCheck = (steps: RepairSteps | undefined, name: string, holds: boolean, rewrote: boolean): void => {
  if (holds) steps?.done("check", rewrote ? `${name} changed the file during the tests. It still holds Connect's settings.` : `${name} did not change the file during the tests.`);
  else steps?.fail("check", "The file no longer holds Connect's settings.");
};

export const repairSay = {
  copy: "Kept in Connect. Connect puts it back if a test fails.",
  notWritten: "Connect could not write the files.",
  started: "Started apart from your open windows.",
  notStarted: (name: string, stop: CanaryStopV1 | undefined): string => stop === "runtime_missing" ? "A part Connect needs to start it is missing."
    : stop === "setup_failed" ? "Connect could not set up the test." : `${name} would not start.`,
  model: (name: string, pass: boolean): string => pass ? `${name} got a model reply through Connect.` : `${name} did not get a model reply through Connect.`,
  tool: (name: string, pass: boolean): string => pass ? `${name} used a Connect tool.` : `${name} did not use a Connect tool.`,
  service: (name: string, stopped: boolean): string => stopped ? `The key works. ${name}'s background service stopped, and the next ${name} window loads Connect again.` : `The key works. ${name}'s background service did not stop.`,
  stillOff: (name: string): string => `${name} still has Connect turned off.`,
  back: "Your files are as they were before the repair.",
  notBack: "The file changed while Connect checked, so Connect left it as it is.",
  changedInTest: (name: string): string => `Your ${name} settings changed while Connect tested them. Run Repair again.`,
  keptNew: (name: string): string => `${name} may have signed out with its old settings, so Connect kept the new ones.`,
} as const;
