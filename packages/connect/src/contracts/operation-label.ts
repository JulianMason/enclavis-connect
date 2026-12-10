/** The words for an operation known only by its method and path, kept as written: "get:/info.0.json" reads "Get info.0.json". Undefined for any other key. */
export const routeOperationLabel = (operationKey: string): string | undefined => {
  const route = /^(get|put|post|delete|patch|head|options|trace):\/(.*)$/i.exec(operationKey);
  if (route === null) return undefined;
  const words = `${route[1]!.toLowerCase()} ${route[2]!.split("/").filter(Boolean).map((part) => part.replace(/^\{(.+)\}$/, "$1")).join(" ")}`.trim();
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
};

/** A key read as lower case words: "createIssue" and "create_issue" both read "create issue". */
export const spacedWords = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_./:-]+/g, " ").trim().toLowerCase();

/** "create_issue" and "github.createIssue" both read "Create issue". A GraphQL root says what the call
 *  does, so "query.book" reads "Query book". An OpenAPI key "get:/info.0.json" reads "Get info.0.json",
 *  its path kept as written. A key with no words stays as it is. */
export const toolWords = (key: string): string => {
  const route = routeOperationLabel(key);
  if (route !== undefined) return route;
  const words = spacedWords(/^(query|mutation|subscription)\./.test(key) || !key.includes(".") ? key : key.slice(key.lastIndexOf(".") + 1) || key);
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : key;
};

/** The name of a logged tool call: the catalogue's own label when it was stored, else its key in words. A row
 *  from an older build, or from a connection since removed, has only its key. */
export const toolCallName = (tool: { readonly kind: "tool" | "code"; readonly operationKey: string; readonly label?: string }): string =>
  tool.kind === "code" ? "Run code" : tool.label ?? toolWords(tool.operationKey);

/** A tool's name after "asks to use": a name that starts with Use drops it, so "Use a login" reads "asks to use a login". */
export const toolToUse = (tool: string): string => tool.replace(/^use\s+/i, "");

/** What a built tool run that the person stopped fails with; a harness reads it as is. */
export const STOPPED_TEXT = "The person stopped this run in Connect.";
/** What Activity and the harness read when the harness cancelled its own request. */
export const HARNESS_STOPPED_TEXT = "Stopped by the harness, so the call did not run.";
/** What Activity and the harness read when the harness left while its approval waited, as when its own time ran out. */
export const HARNESS_LEFT_TEXT = "The harness stopped waiting for this approval, so the call did not run.";

/** Where the person fixes a run that could not happen: the harness's Tool access, Give access back, the schedule's Edit, or Run now. */
export type RunFixV1 = "scope" | "access_ended" | "edit" | "run";

/** Where the person fixes a refused call: a run fix, or Attach for a harness that was detached. */
export type RefusalFixV1 = RunFixV1 | "attach";

/** One action of a built tool, as a person says it: "Notes: Add". */
export const actionWords = (tool: string, action: string): string => `${toolWords(tool)}: ${toolWords(action)}`;

/** A refusal a harness reads, said for the person with the names, or undefined when the message is not one. The code stays in what the harness reads. */
export const refusalForPerson = (message: string, who: { readonly agent: string; readonly account: string; readonly tool: string }): { readonly text: string; readonly fix: RefusalFixV1 } | undefined => {
  if (message.startsWith("connect_paused:")) return { text: "Connect was paused, so this call did not run.", fix: "run" };
  if (message.startsWith("harness_detached:")) return { text: `${who.agent} was detached from Connect, so this call did not run.`, fix: "attach" };
  const source = /^source_(?:off|removed): (.{1,80}?) (?:is turned off|was removed) in Connect/.exec(message)?.[1] ?? who.account;
  if (message.startsWith("source_off:")) return { text: `${source} is turned off, so ${who.tool} did not run.`, fix: "run" };
  if (message.startsWith("source_removed:")) return { text: `${source} was removed, so ${who.tool} did not run.`, fix: "run" };
  if (message.startsWith("toolkit_blocks:")) return { text: `The Toolkit of ${who.agent} does not allow ${who.tool}, so it did not run.`, fix: "run" };
  if (message.startsWith("access_ended:")) { const idle = /went (.{1,40}?) without using/.exec(message)?.[1] ?? "too long"; return { text: `${who.agent} went ${idle} without using ${who.account}, so its access ended.`, fix: "access_ended" }; }
  if (message.startsWith("running_limit:")) return { text: `${who.agent} already has as many calls running as you allow. Wait for one to finish, then try again.`, fix: "run" };
  if (message.startsWith("read_only:")) return { text: `${who.agent} may use only tools that read, and ${who.tool} makes changes.`, fix: "run" };
  if (message.startsWith("code_mode_reads_only:")) return { text: `You let code mode only read, so ${who.tool} did not run. Call it directly instead.`, fix: "run" };
  if (!message.startsWith("outside_tool_scope:")) return undefined;
  return { text: message.includes("that read") ? `${who.agent} may not use ${who.tool}. You set ${who.account} to Read only, and it makes changes.` : `${who.agent} may not use ${who.tool}. You set it to Never.`, fix: "scope" };
};
