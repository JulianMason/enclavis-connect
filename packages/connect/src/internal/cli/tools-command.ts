import { requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect tools [add-github <owner/repo> [path] [ref] --for <harness> [--connection <id>]|check <tool>]";

/** The words after `tools`, as one built tools control action; undefined when they do not make one. */
const asked = (words: readonly string[]): { readonly action: string; readonly input: object } | undefined => {
  const flags = ["--for", "--connection"];
  const flag = (name: string): string | undefined => words.includes(name) ? words[words.indexOf(name) + 1] : undefined;
  const [verb, first, second, third] = words.filter((word, index) => !word.startsWith("--") && !flags.includes(words[index - 1] ?? ""));
  const agentId = flag("--for");
  const connectionId = flag("--connection");
  if (verb === "add-github" && first && agentId) return { action: "built_tools.source", input: { op: "github_add", agentId, locator: first, ...(second ? { path: second } : {}), ...(third ? { ref: third } : {}), ...(connectionId ? { connectionId } : {}) } };
  if (verb === "check" && first) return { action: "built_tools.source", input: { op: "github_check", name: first } };
  return undefined;
};

/** `enclavis-connect tools`: brings built tools in, through the same control actions as the app. Each waits for Make live in the window. */
export const runToolsCommand = async (args: readonly string[]): Promise<number> => {
  let request: ReturnType<typeof asked>;
  try { request = asked(args); } catch (error) { console.error(error instanceof Error ? error.message : "That file could not be read."); return 1; }
  if (request === undefined) { console.error(usage); return 2; }
  try {
    process.stdout.write(`${JSON.stringify(await requestControl(request.action, "commit", request.input), null, 2)}\n`);
    return 0;
  } catch (error) {
    const said = error instanceof Error ? error.message : "tools failed";
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
