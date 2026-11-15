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
