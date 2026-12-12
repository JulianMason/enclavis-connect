import { resolve } from "node:path";
import { requestControl } from "../control/control-client.js";

const usage: Record<string, string> = {
  rules: "Usage: enclavis-connect rules [list|add <connection> <tool> <field> <allow_match|ask_above|block_value> <value>|remove <rule>]",
  feedback: "Usage: enclavis-connect feedback [list|remove <note>|remove all]",
  logins: "Usage: enclavis-connect logins [status|create|unlock|lock|import <file>|find|import-from <source id>... [--primary-password-stdin]|sync <source id> on|off|export passwords|chrome|cancel|always <login id>|ask <login id>|allow-all on|off] [--confirm]",
};

/** The words after the command, as one control action; undefined when they do not make one. */
const asked = (command: string, words: readonly string[]): { readonly action: string; readonly operation: "query" | "commit"; readonly input: object } | undefined => {
  const [verb = "list", ...rest] = words;
  if (command === "rules") {
    if (verb === "list" && rest.length === 0) return { action: "input_rules.read", operation: "query", input: {} };
    const [connectionId, operationKey, field, kind, value] = rest;
    if (verb === "add" && rest.length === 5) return { action: "input_rules.change", operation: "commit", input: { op: "add", connectionId, operationKey, field, kind, value } };
    if (verb === "remove" && rest.length === 1) return { action: "input_rules.change", operation: "commit", input: { op: "remove", ruleId: rest[0] } };
  }
  if (command === "feedback") {
    if (verb === "list" && rest.length === 0) return { action: "feedback.read", operation: "query", input: {} };
    if (verb === "remove" && rest.length === 1 && rest[0] === "all") return { action: "feedback.change", operation: "commit", input: {} };
    if (verb === "remove" && rest.length === 1 && /^[1-9][0-9]{0,15}$/.test(rest[0]!)) return { action: "feedback.change", operation: "commit", input: { feedbackId: Number(rest[0]) } };
  }
  if (command === "logins") {
    if (verb === "list" || verb === "status") return rest.length === 0 ? { action: "logins.read", operation: "query", input: {} } : undefined;
    if ((verb === "create" || verb === "unlock" || verb === "lock") && rest.length === 0) return { action: "logins.change", operation: "commit", input: { op: verb } };
    if (verb === "import" && rest.length === 1) return { action: "logins.change", operation: "commit", input: { op: "import", path: resolve(rest[0]!) } };
    if (verb === "find" && rest.length === 0) return { action: "logins.change", operation: "commit", input: { op: "find" } };
    if (verb === "import-from" && rest.length >= 1) return { action: "logins.change", operation: "commit", input: { op: "import_sources", ids: rest } };
    if (verb === "sync" && rest.length === 2 && (rest[1] === "on" || rest[1] === "off")) return { action: "logins.change", operation: "commit", input: { op: "sync", id: rest[0]!, on: rest[1] === "on" } };
    if (verb === "export" && rest.length === 1 && (rest[0] === "passwords" || rest[0] === "chrome" || rest[0] === "cancel")) return { action: "logins.change", operation: "commit", input: rest[0] === "cancel" ? { op: "export_cancel" } : { op: "export", app: rest[0] } };
    if ((verb === "always" || verb === "ask") && rest.length === 1) return { action: "logins.change", operation: "commit", input: { op: verb, id: rest[0]! } };
    if (verb === "allow-all" && rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) return { action: "logins.change", operation: "commit", input: { op: "allow_all", on: rest[0] === "on" } };
  }
  return undefined;
};

const readStdin = async (): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString("utf8");
};

/** `enclavis-connect rules`, `feedback` and `logins`: owner governance, through the same control actions as the app. */
export const runGovernanceCommand = async (command: string, args: readonly string[]): Promise<number> => {
  const confirm = args.includes("--confirm");
  // A Firefox primary password comes on standard input, so it is in no command line or shell history.
  const stdinPassword = command === "logins" && args.includes("--primary-password-stdin");
  const request = asked(command, args.filter((arg) => arg !== "--confirm" && arg !== "--primary-password-stdin"));
  if (request === undefined || (stdinPassword && !("ids" in request.input))) { console.error(usage[command]); return 2; }
  if (stdinPassword) Object.assign(request.input, { primaryPassword: (await readStdin()).replace(/\r?\n$/, "") });
  try {
    process.stdout.write(`${JSON.stringify(await requestControl(request.action, request.operation, request.input, undefined, command === "logins" ? 15 * 60_000 : undefined, confirm), null, 2)}\n`);
    return 0;
  } catch (error) {
    const said = error instanceof Error ? error.message : `${command} failed`;
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
