import { resolve } from "node:path";
import { worktreeRootOf } from "../agents/memory-project.js";
import { requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect projects [list|add <name> [folder]|rename <project> <name>|remove <project>|only <skill|connection|built_tool|model_connection|model_route> <item> <project>...|everywhere <skill|connection|built_tool|model_connection|model_route> <item>|use <project> <connection>|unuse <project> <connection>]";

/** The words after `projects`, as one projects.read query or projects.change commit; undefined when they do not make one. */
const asked = (words: readonly string[]): { readonly action: "projects.read" | "projects.change"; readonly input: object } | undefined => {
  const [verb = "list", first, second, ...rest] = words;
  const change = (input: object) => ({ action: "projects.change" as const, input });
  // A new project is the repository holding this folder unless the person names another folder.
  if (verb === "list") return { action: "projects.read", input: {} };
  if (verb === "add" && first) return change({ op: "add", name: first, folder: second ? resolve(second) : worktreeRootOf(process.cwd()) ?? process.cwd() });
  if (verb === "rename" && first && second) return change({ op: "rename", project: first, name: second });
  if (verb === "remove" && first) return change({ op: "remove", project: first });
  if (verb === "only" && first && second && rest.length > 0) return change({ op: "scope", kind: first, item: second, projects: rest });
  if (verb === "everywhere" && first && second) return change({ op: "scope", kind: first, item: second, projects: null });
  if ((verb === "use" || verb === "unuse") && first && second) return change({ op: "choose", project: first, connectionId: second, ...(verb === "unuse" ? { clear: true } : {}) });
  return undefined;
};

/** `enclavis-connect projects`: the person's projects, through the same control actions as the app. */
export const runProjectsCommand = async (args: readonly string[]): Promise<number> => {
  const request = asked(args);
  if (request === undefined) { console.error(usage); return 2; }
  try {
    const answer = await requestControl(request.action, request.action === "projects.read" ? "query" : "commit", request.input);
    process.stdout.write(`${JSON.stringify(answer, null, 2)}\n`);
    return 0;
  } catch (error) {
    // A refusal comes back as HTTP 409 with the plain message in its body.
    const said = error instanceof Error ? error.message : "projects failed";
    console.error(/"message":"([^"]+)"/.exec(said)?.[1] ?? said);
    return 1;
  }
};
