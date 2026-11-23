import { useEffect, useState } from "react";
import type { HighlighterCore, ThemedToken } from "shiki/core";

/* File endings Connect colours, by the grammar each needs. Any other file shows plain. */
const LANG: Record<string, string> = { js: "javascript", mjs: "javascript", json: "json", md: "markdown", html: "html", css: "css", sql: "sql" };
// ponytail: tokenises on the main thread, so a file past this size shows plain; move to a worker if big files need colour.
const MOST = 100_000;

let core: Promise<HighlighterCore> | undefined;
/* Loaded on first use, in its own chunk. The theme only names the app's colour tokens, so light and dark follow the page. */
const load = (): Promise<HighlighterCore> => core ??= Promise.all([import("shiki/core"), import("shiki/engine/javascript")]).then(([shiki, engine]) => shiki.createHighlighterCore({
  themes: [shiki.createCssVariablesTheme({ name: "app", variablePrefix: "--code-", fontStyle: false })],
  langs: [import("shiki/langs/javascript.mjs"), import("shiki/langs/json.mjs"), import("shiki/langs/markdown.mjs"), import("shiki/langs/html.mjs"), import("shiki/langs/css.mjs"), import("shiki/langs/sql.mjs")],
  engine: engine.createJavaScriptRegexEngine(),
}));

/** One file's text as coloured tokens, one array per line: null while it loads, for an ending without a grammar, or for a file too big. */
export const useTokens = (text: string, path: string): ThemedToken[][] | null => {
  const lang = LANG[path.slice(path.lastIndexOf(".") + 1).toLowerCase()];
  const [got, setGot] = useState<{ readonly text: string; readonly tokens: ThemedToken[][] } | null>(null);
  useEffect(() => {
    if (!lang || text.length > MOST) return;
    let on = true;
    load().then((shiki) => { if (on) setGot({ text, tokens: shiki.codeToTokens(text, { lang, theme: "app" }).tokens }); }, () => undefined);
    return () => { on = false; };
  }, [text, lang]);
  return lang && got?.text === text ? got.tokens : null;
};
