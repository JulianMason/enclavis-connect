/**
 * Where a member of a JSON file starts and ends, by line number from one.
 *
 * The file is read as written, so the lines are the ones the owner sees in
 * their editor. Nothing means the member is not there, or the text is not JSON.
 */
export const jsonMemberLines = (text: string, path: readonly string[]): { readonly from: number; readonly to: number } | undefined => {
  const wanted = JSON.stringify(path);
  let at = 0;
  let line = 1;
  let found: { from: number; to: number } | undefined;
  const space = (): void => { while (at < text.length && /\s/.test(text[at]!)) { if (text[at] === "\n") line += 1; at += 1; } };
  const string = (): string => {
    const start = at;
    at += 1;
    while (at < text.length && text[at] !== "\"") at += text[at] === "\\" ? 2 : 1;
    at += 1;
    return JSON.parse(text.slice(start, at)) as string;
  };
  const value = (where: readonly string[]): void => {
    space();
    const opener = text[at];
    if (opener === "\"") { string(); return; }
    if (opener !== "{" && opener !== "[") { while (at < text.length && !/[\s,\]}]/.test(text[at]!)) at += 1; return; }
    at += 1;
    space();
    while (at < text.length && text[at] !== (opener === "{" ? "}" : "]")) {
      const from = line;
      const name = opener === "{" ? string() : undefined;
      if (name !== undefined) { space(); at += 1; }
      const inner = name === undefined ? where : [...where, name];
      value(inner);
      if (name !== undefined && JSON.stringify(inner) === wanted) found ??= { from, to: line };
      space();
      if (text[at] === ",") { at += 1; space(); }
    }
    at += 1;
  };
  try { JSON.parse(text); value([]); } catch { return undefined; }
  return found;
};
