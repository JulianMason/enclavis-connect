/** The words for an operation known only by its method and path, kept as written: "get:/info.0.json" reads "Get info.0.json". Undefined for any other key. */
export const routeOperationLabel = (operationKey: string): string | undefined => {
  const route = /^(get|put|post|delete|patch|head|options|trace):\/(.*)$/i.exec(operationKey);
  if (route === null) return undefined;
  const words = `${route[1]!.toLowerCase()} ${route[2]!.split("/").filter(Boolean).map((part) => part.replace(/^\{(.+)\}$/, "$1")).join(" ")}`.trim();
  return `${words[0]!.toUpperCase()}${words.slice(1)}`;
};
