/* The one press set up as the window runs it. The finding and the order live in the core's
   set-up contract, which `enclavis-connect setup` runs too; this file only keeps its progress
   across pages and says the outcome. */
import { useSyncExternalStore } from "react";
import { toast } from "sonner";

import { changeAgent, findSetUp, runSetUp, type ControlAsk, type SetUpLineV1, type SetUpResultV1 } from "../../../../packages/connect/src/contracts/set-up";
import { factsFor } from "../data/agents";
import type { Thing } from "../data/types";
import { envelope, errorText } from "./change";
import { heardRepair } from "./repair-said";
import { createControlTransport } from "./transport";
import type { ControlTransport } from "./types";

let transport: ControlTransport | undefined;
const port = (): ControlTransport => transport ??= createControlTransport();
const ask: ControlAsk = (actionId, operation, input) => port().action(envelope(actionId, operation, input));

export interface SetUpView {
  readonly phase: "idle" | "finding" | "ready" | "running" | "settled";
  readonly lines: readonly SetUpLineV1[];
  readonly needsModel: boolean;
  /** Ticks the person changed by hand, by line. */
  readonly flips: ReadonlyMap<string, boolean>;
  readonly error?: string;
}
let view: SetUpView = { phase: "idle", lines: [], needsModel: false, flips: new Map() };
const heard = new Set<() => void>();
const set = (next: Partial<SetUpView>) => { view = { ...view, ...next }; heard.forEach((listener) => listener()); };
const subscribe = (listener: () => void) => { heard.add(listener); return () => { heard.delete(listener); }; };
export const useSetUp = (): SetUpView => useSyncExternalStore(subscribe, () => view);

export const ticked = (line: SetUpLineV1, flips: SetUpView["flips"] = view.flips): boolean => line.state === "todo" && (flips.get(line.id) ?? !line.off);
export const flip = (id: string, on: boolean) => set({ flips: new Map(view.flips).set(id, on) });

export const findNow = async () => {
  if (view.phase === "finding" || view.phase === "running") return;
  set({ phase: "finding" });
  try { const found = await findSetUp(ask); set({ phase: "ready", lines: found.lines, needsModel: found.needsModel, error: undefined }); }
  catch (error) { set({ phase: "ready", error: errorText(error) }); }
};

/** Runs the ticked lines, or one line again. It reads the Mac again first, so a line already settled elsewhere is not run twice. */
export const setUpNow = async (refresh?: () => unknown, only?: string) => {
  if (view.phase === "running") return;
  set({ phase: "running", error: undefined });
  try {
    const found: SetUpResultV1 = await findSetUp(ask);
    const picked = new Set(found.lines.filter((line) => only === undefined ? ticked(line) : line.id === only && line.state === "todo").map((line) => line.id));
    set({ lines: found.lines, needsModel: found.needsModel });
    const done = await runSetUp(ask, found, picked, (line) => {
      if (line.kind === "harness" && line.agentId && (line.state === "done" || line.state === "failed")) heardRepair(line.agentId, line.state === "done" ? undefined : line.said);
      set({ lines: view.lines.map((one) => one.id === line.id ? line : one) });
    });
    set({ phase: "settled", lines: done.lines, needsModel: done.needsModel });
  } catch (error) { set({ phase: "settled", error: errorText(error) }); }
  await refresh?.();
};

const openPage = (name: string, url: string | undefined) => {
  if (!url) { toast.error(`Connect has no install page for ${name}. Search for ${name} on its maker's site.`); return; }
  void port().openAuthorization(url).catch((error) => toast.error(errorText(error)));
};

/** Installs a harness Connect can fetch itself, with its progress in one toast. One it cannot fetch opens the maker's install page. */
export const installHarness = async (name: string, thing: Thing | undefined, refresh?: () => unknown) => {
  const control = thing?.agentControl;
  const page = control?.page ?? factsFor(name)?.page;
  if (!control?.acquire) { openPage(name, page); toast(`Install ${name} from its page. Connect finds it by itself when it is done.`); return; }
  const id = toast.loading(`Installing ${name}`);
  const change = await changeAgent(ask, "acquire", control.agentId);
  if (change.state === "done") toast.success(`${name} is installed. Attach it to use it with Connect.`, { id });
  else if (change.state === "pending") { openPage(name, change.url ?? page); toast(change.said ?? `Finish the install in your browser.`, { id }); }
  else toast.error(change.said ?? `${name} did not install.`, { id, ...(page ? { action: { label: "Open the install page", onClick: () => openPage(name, page) } } : {}) });
  await refresh?.();
};

/** Attaches every harness found on this Mac at once, each with its own test. */
export const attachAll = async (things: readonly Thing[], refresh?: () => unknown) => {
  const lines = things.flatMap((thing): SetUpLineV1[] => thing.agentControl ? [{ id: `harness:${thing.agentControl.agentId}`, kind: "harness", label: thing.name, agentId: thing.agentControl.agentId, state: "todo" }] : []);
  const id = toast.loading(`Attaching ${lines.length} harnesses`);
  const done = await runSetUp(ask, { schema: "SetUpResultV1", lines, needsModel: false, changed: 0 });
  const missed = done.lines.filter((line) => line.state !== "done");
  if (!missed.length) toast.success(`Attached ${lines.length} harnesses. Start a new session in each to use Connect.`, { id });
  else toast.error(missed.map((line) => `${line.label} did not attach. ${line.said ?? ""}`.trim()).join(" "), { id });
  await refresh?.();
};
