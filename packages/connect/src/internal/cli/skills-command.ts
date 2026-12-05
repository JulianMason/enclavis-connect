import { readFileSync } from "node:fs";
import { requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect skills [list|show <skill> [version]|add-github <owner/repo> [path] [ref] [--connection <id>]|add-address <https address>|source <source>|install <source> <name>...|live <skill> <digest>|decline <skill>|check <source>|remove-source <source> [--remove-live]|create <name> <SKILL.md file>|edit <skill> <SKILL.md file>|rollback <skill> <version> <digest>|delete <skill>]";

/** The words after `skills`, as one skills.read query or skills.change commit; undefined when they do not make one. */
const asked = (words: readonly string[]): { readonly action: "skills.read"; readonly input: object } | { readonly action: "skills.change"; readonly input: object } | undefined => {
  const flag = (name: string): string | undefined => words.includes(name) ? words[words.indexOf(name) + 1] : undefined;
  const connectionId = flag("--connection");
  const [verb = "list", first, second, third] = words.filter((word, index) => !word.startsWith("--") && words[index - 1] !== "--connection");
  const read = (input: object) => ({ action: "skills.read" as const, input });
  const change = (input: object) => ({ action: "skills.change" as const, input });
  const fileText = (path: string): string => readFileSync(path, "utf8");
  if (verb === "list") return read({});
  if (verb === "show" && first) return read({ skillId: first, ...(second ? { revision: Number(second) } : {}) });
  if (verb === "source" && first) return read({ sourceId: first });
  if (verb === "add-github" && first) return change({ op: "add_source", kind: "github", locator: first, ...(second ? { path: second } : {}), ...(third ? { ref: third } : {}), ...(connectionId ? { connectionId } : {}) });
  if (verb === "add-address" && first) return change({ op: "add_source", kind: "address", locator: first });
  if (verb === "install" && first && second) return change({ op: "install", sourceId: first, names: words.slice(words.indexOf(first) + 1).filter((word) => !word.startsWith("--")) });
  if (verb === "live" && first && second) return change({ op: "make_live", skillId: first, digest: second });
  if (verb === "decline" && first) return change({ op: "decline", skillId: first });
  if (verb === "check" && first) return change({ op: "check", sourceId: first });
  if (verb === "remove-source" && first) return change({ op: "remove_source", sourceId: first, removeLiveSkills: words.includes("--remove-live") });
  if (verb === "create" && first && second) return change({ op: "create", name: first, text: fileText(second) });
  if (verb === "edit" && first && second) return change({ op: "edit", skillId: first, text: fileText(second) });
  if (verb === "rollback" && first && second && third) return change({ op: "rollback", skillId: first, revision: Number(second), digest: third });
  if (verb === "delete" && first) return change({ op: "delete", skillId: first });
  return undefined;
};

/** `enclavis-connect skills`: the person's skill library, through the same control actions as the app. */
export const runSkillsCommand = async (args: readonly string[]): Promise<number> => {
  let request: ReturnType<typeof asked>;
  try { request = asked(args); } catch (error) { console.error(error instanceof Error ? error.message : "That file could not be read."); return 1; }
  if (request === undefined) { console.error(usage); return 2; }
  try {
    const answer = await requestControl(request.action, request.action === "skills.read" ? "query" : "commit", request.input);
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    return 0;
  } catch (error) {
    // A refusal comes back as HTTP 409 with the plain message in its body.
    const said = error instanceof Error ? error.message : "skills failed";
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
