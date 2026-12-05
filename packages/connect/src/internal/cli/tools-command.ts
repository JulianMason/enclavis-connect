import { readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, resolve } from "node:path";
import { requestControl } from "../control/control-client.js";

const usage = "Usage: enclavis-connect tools [add-github <owner/repo> [path] [ref] --for <harness> [--connection <id>]|import-executor <folder> --for <harness> [--name <tool>]|check <tool>|edit <tool> <version> <path> <file> --message <what changed>]";
/* The control request carries the folder, so it stays under the 1 MiB a command may hold. */
const FOLDER_MOST = 900 * 1024;

/** An Executor app folder's text files by path, leaving out node_modules and hidden files. */
const readFolder = (root: string): Record<string, string> => {
  const files: Record<string, string> = {};
  let size = 0;
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    const path = relative(root, join(entry.parentPath, entry.name)).split("\\").join("/");
    if (!entry.isFile() || path.split("/").some((part) => part.startsWith(".") || part === "node_modules")) continue;
    const bytes = readFileSync(join(root, path));
    if (bytes.includes(0)) continue;
    size += bytes.length;
    if (size > FOLDER_MOST) throw new Error("The folder holds more than 900 KiB of text. Choose the folder of one Executor app.");
    files[path] = bytes.toString("utf8");
  }
  return files;
};

/** The words after `tools`, as one built tools control action; undefined when they do not make one. */
const asked = (words: readonly string[]): { readonly action: string; readonly input: object } | undefined => {
  const flags = ["--for", "--connection", "--name", "--message"];
  const flag = (name: string): string | undefined => words.includes(name) ? words[words.indexOf(name) + 1] : undefined;
  const [verb, first, second, third, fourth] = words.filter((word, index) => !word.startsWith("--") && !flags.includes(words[index - 1] ?? ""));
  const agentId = flag("--for");
  const connectionId = flag("--connection");
  if (verb === "add-github" && first && agentId) return { action: "built_tools.source", input: { op: "github_add", agentId, locator: first, ...(second ? { path: second } : {}), ...(third ? { ref: third } : {}), ...(connectionId ? { connectionId } : {}) } };
  const name = flag("--name");
  if (verb === "import-executor" && first && agentId) return { action: "built_tools.source", input: { op: "executor_import", agentId, label: basename(resolve(first)), files: readFolder(resolve(first)), ...(name ? { name } : {}) } };
  if (verb === "check" && first) return { action: "built_tools.source", input: { op: "github_check", name: first } };
  const message = flag("--message");
  if (verb === "edit" && first && second && third && fourth && message) return { action: "built_tools.source", input: { op: "edit", name: first, baseVersion: Number(second), message, files: { [third]: readFileSync(resolve(fourth), "utf8") } } };
  return undefined;
};

/** `enclavis-connect tools`: brings built tools in or changes one, through the same control actions as the app. Each waits for Make live in the window. */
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
