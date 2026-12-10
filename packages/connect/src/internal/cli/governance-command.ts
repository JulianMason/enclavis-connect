import { resolve } from "node:path";
import { requestControl } from "../control/control-client.js";

const usage: Record<string, string> = {
  rules: "Usage: enclavis-connect rules [list|add <connection> <tool> <field> <allow_match|ask_above|block_value> <value>|remove <rule>]",
  feedback: "Usage: enclavis-connect feedback [list|remove <note>|remove all]",
  logins: "Usage: enclavis-connect logins [status|create|unlock|lock|import <file>|always <title>|ask <title>|allow-all on|off] [--confirm]",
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
    const title = rest.join(" ").trim();
    if (verb === "list" || verb === "status") return rest.length === 0 ? { action: "logins.read", operation: "query", input: {} } : undefined;
    if ((verb === "create" || verb === "unlock" || verb === "lock") && rest.length === 0) return { action: "logins.change", operation: "commit", input: { op: verb } };
    if (verb === "import" && rest.length === 1) return { action: "logins.change", operation: "commit", input: { op: "import", path: resolve(rest[0]!) } };
    if ((verb === "always" || verb === "ask") && title.length > 0) return { action: "logins.change", operation: "commit", input: { op: verb, title } };
    if (verb === "allow-all" && rest.length === 1 && (rest[0] === "on" || rest[0] === "off")) return { action: "logins.change", operation: "commit", input: { op: "allow_all", on: rest[0] === "on" } };
  }
  return undefined;
};

/** `enclavis-connect rules`, `feedback` and `logins`: owner governance, through the same control actions as the app. */
export const runGovernanceCommand = async (command: string, args: readonly string[]): Promise<number> => {
  const confirm = args.includes("--confirm");
  const request = asked(command, args.filter((arg) => arg !== "--confirm"));
  if (request === undefined) { console.error(usage[command]); return 2; }
  try {
    process.stdout.write(`${JSON.stringify(await requestControl(request.action, request.operation, request.input, undefined, command === "logins" ? 15 * 60_000 : undefined, confirm), null, 2)}\n`);
    return 0;
  } catch (error) {
    const said = error instanceof Error ? error.message : `${command} failed`;
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
