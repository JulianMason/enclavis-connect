import { controlSocketPath, requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect report \"<what happened>\"|list|show <id>|send <id>|drop <id>|mode ask|auto|off|from-feedback <note>|settings [--repository <owner/name>|none] [--connection <id>|none] [--intake <https address>|none] [--confirm]";

const option = (words: readonly string[], name: string): string | null | undefined => {
  const at = words.indexOf(name);
  if (at < 0) return undefined;
  const value = words[at + 1];
  return value === "none" ? null : value;
};

/** The words after `report`, as one control action; undefined when they do not make one. */
const asked = (words: readonly string[]): { readonly operation: "query" | "commit"; readonly input: object } | undefined => {
  const [verb, ...rest] = words;
  const id = rest[0];
  if (verb === undefined) return undefined;
  if (verb === "list" && rest.length === 0) return { operation: "query", input: {} };
  if (verb === "show" && rest.length === 1) return { operation: "query", input: { reportId: id } };
  if ((verb === "send" || verb === "drop") && rest.length === 1) return { operation: "commit", input: { op: verb, reportId: id } };
  if (verb === "mode" && rest.length === 1 && ["ask", "auto", "off"].includes(id!)) return { operation: "commit", input: { op: "mode", mode: id } };
  if (verb === "from-feedback" && rest.length === 1 && /^[1-9][0-9]{0,15}$/.test(id!)) return { operation: "commit", input: { op: "from_feedback", feedbackId: Number(id) } };
  if (verb === "settings") {
    const repository = option(rest, "--repository");
    const connectionId = option(rest, "--connection");
    const intakeUrl = option(rest, "--intake");
    return { operation: "commit", input: { op: "settings", ...(repository === undefined ? {} : { repository }), ...(connectionId === undefined ? {} : { connectionId }), ...(intakeUrl === undefined ? {} : { intakeUrl }) } };
  }
  if (rest.length === 0 && !["list", "show", "send", "drop", "mode", "from-feedback", "settings"].includes(verb)) return { operation: "commit", input: { op: "make", text: verb } };
  return undefined;
};

/** `enclavis-connect report`: Connect's reports about itself, through the same control actions as the window. */
export const runReportCommand = async (args: readonly string[]): Promise<number> => {
  const confirm = args.includes("--confirm");
  const request = asked(args.filter((arg) => arg !== "--confirm"));
  if (request === undefined) { console.error(usage); return 2; }
  try {
    const action = request.operation === "query" ? "reports.read" : "reports.change";
    process.stdout.write(`${JSON.stringify(await requestControl(action, request.operation, request.input, controlSocketPath(), 120_000, confirm), null, 2)}\n`);
    return 0;
  } catch (error) {
    const said = error instanceof Error ? error.message : "report failed";
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
