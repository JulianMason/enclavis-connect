import { requestControl } from "../control/control-client.js";

const usage: Record<string, string> = {
  rules: "Usage: enclavis-connect rules [list|add <connection> <tool> <field> <allow_match|ask_above|block_value> <value>|remove <rule>]",
  feedback: "Usage: enclavis-connect feedback [list|remove <note>|remove all]",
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
  return undefined;
};

/** `enclavis-connect rules` and `feedback`: owner governance, through the same control actions as the app. */
export const runGovernanceCommand = async (command: string, args: readonly string[]): Promise<number> => {
  const request = asked(command, args);
  if (request === undefined) { console.error(usage[command]); return 2; }
  try {
    process.stdout.write(`${JSON.stringify(await requestControl(request.action, request.operation, request.input), null, 2)}\n`);
    return 0;
  } catch (error) {
    const said = error instanceof Error ? error.message : `${command} failed`;
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
