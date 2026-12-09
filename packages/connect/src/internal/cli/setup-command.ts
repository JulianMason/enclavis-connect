import { findSetUp, runSetUp, type SetUpLineV1, type SetUpResultV1 } from "../../contracts/set-up.js";
import { requestControl } from "../control/control-client.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { said } from "./headless-command.js";

const USAGE = "Usage: enclavis-connect setup [--dry-run] [--json] [--use-env-keys] [--confirm]";
const NAMES: Readonly<Record<SetUpLineV1["kind"], string>> = { model: "Model", harness: "Harness", server: "Tool server", skill: "Skill", plugin: "Plugin" };
const HERE = process.platform === "darwin" ? "this Mac" : "this computer";
/** What the window's answer, or Connect's refusal to ask, says to the person, and their next step. */
interface WindowSaysV1 { readonly said: string; readonly fix: string }
const ANSWERS = (again: string): Readonly<Record<string, WindowSaysV1>> => ({
  declined: { said: "You declined in the Connect window, so Connect changed nothing.", fix: `Run ${again} to ask once more.` },
  expired: { said: "Nobody answered in the Connect window in time, so Connect changed nothing.", fix: `Run ${again} to ask once more.` },
  changed: { said: "Something on this computer changed after the ask, so Connect changed nothing.", fix: `Run ${again} to see the new list.` },
  ended: { said: "The ask ended before you answered, so Connect changed nothing.", fix: `Run ${again} to ask again.` },
  stopped: { said: "Connect stopped while it set up.", fix: `Run ${again} to see what is left.` },
  app_closed: { said: "Connect asks for your yes in its window before it adds or attaches anything.", fix: `Open the Connect app on ${HERE}, then run ${again}.` },
  ask_open: { said: "Another program already waits for your yes in the Connect window.", fix: `Answer it in the Connect window, then run ${again}.` },
  cannot_name: { said: "Connect could not name every change for its window, so it did not ask.", fix: "Open Connect and press Set up on Home." },
});
const pause = (ms: number) => new Promise((done) => setTimeout(done, ms));

/*
 * Asks the Connect window for one Approve of the whole plan Connect finds here, then waits for it.
 * Connect names the plan and, on Approve, commits it itself; this only reads the answer.
 * Undefined where no window can answer an ask, as on a headless Connect, where --confirm stays the way.
 */
const askWindow = async (useEnvKeys: boolean, answers: Readonly<Record<string, WindowSaysV1>>): Promise<SetUpResultV1 | WindowSaysV1 | undefined> => {
  let askId: string;
  try { askId = String((await requestControl("browser_access.change", "commit", { op: "ask", ...useEnvKeys ? { useEnvKeys } : {} }) as { askId?: unknown }).askId); }
  catch (error) { const code = /"error":"([a-z_]+)"/.exec(error instanceof Error ? error.message : "")?.[1]; return code === undefined ? undefined : answers[code]; }
  process.stderr.write("Waiting for Approve in the Connect window.\n");
  for (let missed = 0, running = false; ;) {
    await pause(1500);
    let read: { asked?: unknown; result?: { error?: unknown } & SetUpResultV1 };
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

/** `run` is set when the fix is one command the caller may run itself. */
interface NeedV1 { readonly said: string; readonly fix: string; readonly for: string[]; readonly run?: string }
export interface SetUpReportV1 {
  readonly schema: "SetUpReportV1";
  readonly dryRun: boolean;
  readonly changed: number;
  /** Set up by this run, or on a dry run what it would set up. */
  readonly setUp: readonly { readonly kind: string; readonly label: string; readonly said: string }[];
  readonly skipped: readonly { readonly kind: string; readonly label: string; readonly why: string }[];
  readonly needsPerson: readonly NeedV1[];
  readonly failed: readonly { readonly kind: string; readonly label: string; readonly said: string }[];
}

/* The one sentence and the one step for each thing only the person can do, said for this computer. */
const report = (result: SetUpResultV1, dryRun: boolean, confirmed: boolean, again: string, windowSays?: WindowSaysV1): SetUpReportV1 => {
  const lines = result.lines;
  const needs = new Map<string, NeedV1>();
  const need = (key: string, text: string, fix: string, label?: string, run?: string) => {
    const item = needs.get(key) ?? { said: text, fix, for: [], ...(run === undefined ? {} : { run }) };
    if (label !== undefined && !item.for.includes(label)) item.for.push(label);
    needs.set(key, item);
  };
  const keyed = lines.some((line) => line.kind === "model" && line.off && line.heldBack === undefined);
  const addModel = `Open Connect, then Models, then Add provider.${keyed ? " Or run enclavis-connect setup --use-env-keys to use the key Connect found." : ""}`;
  if (result.needsModel) need("model", "Connect has no model yet, so a harness has nothing to run.", addModel);
  for (const line of lines.filter((one) => one.state === "needs_person")) {
    if (line.need === "model") need("model", "Connect has no model yet, so a harness has nothing to run.", addModel, line.label);
    else if (line.need === "window" && windowSays !== undefined) need("window", windowSays.said, windowSays.fix, line.label);
    else if (line.need === "window") {
      const viaCommand = connectEnvironment.noMacDesktop() && !confirmed;
      need("window", "Connect asks for your yes in its window before it adds or attaches anything.", viaCommand ? `Run ${again}` : "Open Connect and press Set up on Home.", line.label, viaCommand ? again : undefined);
    }
    else need(`fix:${line.id}`, `${line.label}: ${line.said ?? "Connect could not do this by itself."}`, line.kind === "harness" ? `Open Connect, then Harnesses, then ${line.label}.` : "Then run enclavis-connect setup again.", line.label);
  }
  const allow = "enclavis-connect control enclavis.allow commit '{}' --confirm";
  for (const line of lines.filter((one) => one.need === "allow" && one.state !== "todo")) need("allow", "Your harnesses cannot use Enclavis yet.", connectEnvironment.noMacDesktop() ? `Run ${allow}` : "Open Connect, then Account, then Allow.", line.label, connectEnvironment.noMacDesktop() ? allow : undefined);
  /* Held back lines are never in the plan: only the person can pick them, in the app. */
  for (const line of lines.filter((one) => one.state === "todo" && one.heldBack !== undefined)) need(`held:${line.heldBack}`, line.heldBack!, "Open Connect, then Harnesses, then Import from harnesses, and pick it there.", line.label);
  const of = (line: SetUpLineV1) => ({ kind: line.kind, label: line.label });
  return {
    schema: "SetUpReportV1",
    dryRun,
    changed: dryRun ? 0 : result.changed,
    setUp: lines.filter((line) => dryRun ? line.state === "todo" && !line.off : line.state === "done").map((line) => ({ ...of(line), said: dryRun ? (line.need === "allow" ? "Would attach. Allow it in Connect to use your Enclavis models." : line.kind === "harness" ? "Would attach and test." : "Would add.") : line.said ?? "Done." })),
    skipped: [
      ...lines.filter((line) => line.state === "skipped" || line.off && line.state === "todo" && line.heldBack === undefined).map((line) => ({ ...of(line), why: line.off ? `${(line.detail ?? line.note ?? "A key was found").replace(/\.$/, "")}. Left off. Add --use-env-keys to use it.` : line.said ?? "Nothing to do." })),
      ...lines.flatMap((line) => (line.skillsNotAdded ?? []).map((skill) => ({ kind: "skill", label: skill.label, why: `Not added to ${line.label}. ${skill.why}` }))),
    ],
    needsPerson: [...needs.values()],
    failed: lines.filter((line) => line.state === "failed").map((line) => ({ ...of(line), said: line.said ?? "It failed." })),
  };
};

const print = (out: SetUpReportV1) => {
  const block = (title: string, rows: readonly string[]) => rows.length ? `${title}\n${rows.map((row) => `  ${row}\n`).join("")}` : "";
  const head = out.dryRun ? "Dry run. Nothing changed.\n" : out.changed === 0 && !out.failed.length ? (out.needsPerson.length ? "Connect changed nothing. What is left needs you.\n" : "Nothing to change. Connect is already set up.\n") : "";
  process.stdout.write([
    head,
    block(out.dryRun ? "Would set up" : "Set up", out.setUp.map((row) => `${NAMES[row.kind as SetUpLineV1["kind"]]} ${row.label}: ${row.said}`)),
    block("Skipped", out.skipped.map((row) => `${NAMES[row.kind as SetUpLineV1["kind"]]} ${row.label}: ${row.why}`)),
    block("Failed", out.failed.map((row) => `${NAMES[row.kind as SetUpLineV1["kind"]]} ${row.label}: ${row.said}`)),
    block("Needs you", out.needsPerson.map((row) => `${row.said}${row.for.length ? ` (${row.for.join(", ")})` : ""}\n    ${row.fix}`)),
  ].join(""));
};

/** enclavis-connect setup: the Home card's one press set up. Where Connect has a window, one Approve there covers the whole plan. */
export const runSetupCommand = async (args: readonly string[]): Promise<number> => {
  const flags = new Set(args);
  if (args.some((arg) => !["--dry-run", "--json", "--use-env-keys", "--confirm"].includes(arg))) { console.error(USAGE); return 2; }
  /* --confirm stands in for the window only on a headless Connect, exactly as it does for enclavis-connect control. */
  const ask = (actionId: string, operation: "query" | "prepare" | "commit", input: Record<string, unknown>) => requestControl(actionId, operation, input, undefined, undefined, flags.has("--confirm"));
  try {
    const found = await findSetUp(ask, { useEnvKeys: flags.has("--use-env-keys") });
    const first = flags.has("--dry-run") ? found : await runSetUp(ask, found);
    const rerun = ["enclavis-connect setup", ...args.filter((arg) => arg !== "--dry-run" && arg !== "--confirm" && arg !== "--json")].join(" ");
    /* The window guard met a Connect that may have a window: ask it once for the whole plan. What went through before the ask stays counted. */
    const asked = first.lines.some((line) => line.state === "needs_person" && line.need === "window") ? await askWindow(flags.has("--use-env-keys"), ANSWERS(rerun)) : undefined;
    const done = new Map(first.lines.filter((line) => line.state === "done").map((line) => [line.id, line]));
    const result = asked === undefined || !("schema" in asked) ? first : { ...asked, lines: asked.lines.map((line) => done.get(line.id) ?? line), changed: asked.changed + first.changed };
    const again = ["enclavis-connect setup", ...args.filter((arg) => arg !== "--dry-run" && arg !== "--confirm"), "--confirm"].join(" ");
    const out = report(result, flags.has("--dry-run"), flags.has("--confirm"), again, asked !== undefined && !("schema" in asked) ? asked : undefined);
    if (flags.has("--json")) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`); else print(out);
    return out.failed.length ? 1 : 0;
  } catch (error) {
    console.error(said(error));
    return 1;
  }
};
