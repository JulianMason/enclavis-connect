import { findSetUp, runSetUp, type SetUpLineV1, type SetUpResultV1 } from "../../contracts/set-up.js";
import { requestControl } from "../control/control-client.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";
import { said } from "./headless-command.js";

const USAGE = "Usage: enclavis-connect setup [--dry-run] [--json] [--use-env-keys] [--confirm]";
const NAMES: Readonly<Record<SetUpLineV1["kind"], string>> = { model: "Model", harness: "Harness", server: "Tool server", skill: "Skill", plugin: "Plugin" };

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
const report = (result: SetUpResultV1, dryRun: boolean, confirmed: boolean, again: string): SetUpReportV1 => {
  const needs = new Map<string, NeedV1>();
  const need = (key: string, text: string, fix: string, label?: string, run?: string) => {
    const item = needs.get(key) ?? { said: text, fix, for: [], ...(run === undefined ? {} : { run }) };
    if (label !== undefined && !item.for.includes(label)) item.for.push(label);
    needs.set(key, item);
  };
  const keyed = result.lines.some((line) => line.kind === "model" && line.off);
  const addModel = `Open Connect, then Models, then Add provider.${keyed ? " Or run enclavis-connect setup --use-env-keys to use the key Connect found." : ""}`;
  if (result.needsModel) need("model", "Connect has no model yet, so a harness has nothing to run.", addModel);
  for (const line of result.lines.filter((one) => one.state === "needs_person")) {
    if (line.need === "model") need("model", "Connect has no model yet, so a harness has nothing to run.", addModel, line.label);
    else if (line.need === "window") {
      const viaCommand = connectEnvironment.noMacDesktop() && !confirmed;
      need("window", "Connect asks for your yes in its window before it adds or attaches anything.", viaCommand ? `Run ${again}` : "Open Connect and press Set up on Home.", line.label, viaCommand ? again : undefined);
    }
    else need(`fix:${line.id}`, `${line.label}: ${line.said ?? "Connect could not do this by itself."}`, line.kind === "harness" ? `Open Connect, then Harnesses, then ${line.label}.` : "Then run enclavis-connect setup again.", line.label);
  }
  const of = (line: SetUpLineV1) => ({ kind: line.kind, label: line.label });
  return {
    schema: "SetUpReportV1",
    dryRun,
    changed: dryRun ? 0 : result.changed,
    setUp: result.lines.filter((line) => dryRun ? line.state === "todo" && !line.off : line.state === "done").map((line) => ({ ...of(line), said: dryRun ? (line.kind === "harness" ? "Would attach and test." : "Would add.") : line.said ?? "Done." })),
    skipped: result.lines.filter((line) => line.state === "skipped" || line.off && line.state === "todo").map((line) => ({ ...of(line), why: line.off ? `${line.note ?? "A key was found"}. Left off. Add --use-env-keys to use it.` : line.said ?? "Nothing to do." })),
    needsPerson: [...needs.values()],
    failed: result.lines.filter((line) => line.state === "failed").map((line) => ({ ...of(line), said: line.said ?? "It failed." })),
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

/** enclavis-connect setup: the Home card's one press set up, with no prompt and no window. */
export const runSetupCommand = async (args: readonly string[]): Promise<number> => {
  const flags = new Set(args);
  if (args.some((arg) => !["--dry-run", "--json", "--use-env-keys", "--confirm"].includes(arg))) { console.error(USAGE); return 2; }
  /* --confirm stands in for the window only on a headless Connect, exactly as it does for enclavis-connect control. */
  const ask = (actionId: string, operation: "query" | "prepare" | "commit", input: Record<string, unknown>) => requestControl(actionId, operation, input, undefined, undefined, flags.has("--confirm"));
  try {
    const found = await findSetUp(ask, { useEnvKeys: flags.has("--use-env-keys") });
    const result = flags.has("--dry-run") ? found : await runSetUp(ask, found);
    const again = ["enclavis-connect setup", ...args.filter((arg) => arg !== "--dry-run" && arg !== "--confirm"), "--confirm"].join(" ");
    const out = report(result, flags.has("--dry-run"), flags.has("--confirm"), again);
    if (flags.has("--json")) process.stdout.write(`${JSON.stringify(out, null, 2)}\n`); else print(out);
    return out.failed.length ? 1 : 0;
  } catch (error) {
    console.error(said(error));
    return 1;
  }
};
