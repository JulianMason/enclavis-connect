import { requestControl } from "../control/control-client.js";

/** What the window's answer, or Connect's refusal to ask, says to the person, and their next step. */
export interface WindowSaysV1 { readonly said: string; readonly fix: string }

const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/*
 * Asks the Connect window, or a paired phone, for one Approve of what Connect names from `asked`, then waits for it.
 * Connect names it and, on Approve, does it itself; this only reads the answer, once.
 * Undefined where neither a window nor a phone can answer an ask, as on a headless Connect, where --confirm stays the way.
 * Connect's own refusal of what was asked is thrown with its reason.
 */
export const askWindow = async <R>(asked: Readonly<Record<string, unknown>>, answers: Readonly<Record<string, WindowSaysV1>>): Promise<R | WindowSaysV1 | undefined> => {
  let started: { readonly askId?: unknown; readonly phone?: unknown; readonly window?: unknown };
  try { started = await requestControl("browser_access.change", "commit", { op: "ask", ...asked }) as typeof started; }
  catch (error) {
    const code = /"error":"([a-z_]+)"/.exec(error instanceof Error ? error.message : "")?.[1];
    if (code === "ask_refused") throw error;
    return code === undefined ? undefined : answers[code];
  }
  // While the phone remote is on, a paired phone may answer too; with no window open, only the phone can.
  const askId = String(started.askId);
  const where = started.phone !== true ? "in the Connect window" : started.window === false ? "on your phone" : "in the Connect window or on your phone";
  process.stderr.write(`Waiting for Approve ${where}.\n`);
  for (let missed = 0, running = false; ;) {
    await pause(1500);
    let read: { asked?: unknown; result?: R & { error?: unknown } };
    try { read = await requestControl("browser_access.read", "query", { askId }) as typeof read; missed = 0; }
    catch (error) {
      // An ask lives only while Connect runs, so a restart ends it as surely as a 404 does.
      const gone = running ? answers.stopped : answers.ended;
      if (error instanceof Error && error.message.includes("HTTP 404")) return gone;
      // ponytail: three reads in a row with no answer end the wait; Connect is gone or restarting.
      if ((missed += 1) >= 3) return gone;
      continue;
    }
    running = read.asked === "running";
    if (read.asked === "waiting" || read.asked === "running") continue;
    if (read.asked !== "done" || read.result === undefined) return answers[String(read.asked)] ?? answers.ended;
    if (typeof read.result.error === "string") throw new Error(read.result.error);
    return read.result;
  }
};
