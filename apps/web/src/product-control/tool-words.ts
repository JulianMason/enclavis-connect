const spaced = (key: string): string => key.replace(/([a-z0-9])([A-Z])/g, "$1 $2").replace(/[_./:-]+/g, " ").trim().toLowerCase();

/** "create_issue" and "github.createIssue" both read "Create issue". A GraphQL root says what the call
 *  does, so "query.book" reads "Query book". An OpenAPI key "get:/info.0.json" reads "Get info.0.json",
 *  its path kept as written. A key with no words stays as it is. */
export const toolWords = (key: string): string => {
  const route = /^(get|put|post|delete|patch|head|options|trace):\/(.*)$/i.exec(key);
  if (route !== null) {
    const said = `${route[1]!.toLowerCase()} ${route[2]!.split("/").filter(Boolean).map((part) => part.replace(/^\{(.+)\}$/, "$1")).join(" ")}`.trim();
    return `${said[0]!.toUpperCase()}${said.slice(1)}`;
  }
  const words = spaced(/^(query|mutation|subscription)\./.test(key) || !key.includes(".") ? key : key.slice(key.lastIndexOf(".") + 1) || key);
  return words ? `${words[0]!.toUpperCase()}${words.slice(1)}` : key;
};

/** Rewrites snake_case and camelCase tool names inside a sentence, leaving every other word alone. */
export const plainToolNames = (text: string): string => text.replace(/\b[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+\b|\b[a-z]+[A-Z][A-Za-z0-9]*\b/g, spaced);

/** An operation's own label, or its key in words when the source gave it no label of its own. */
export const operationName = (operation: { readonly operationKey: string; readonly label: string }): string => operation.label === operation.operationKey ? toolWords(operation.operationKey) : operation.label;
