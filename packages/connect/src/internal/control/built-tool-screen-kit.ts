/*
 * What every built tool screen gets from Connect, on the screen's own origin:
 * connect.css, Connect's type, colours and plain controls in light and dark,
 * and connect.js, the screen's calls into its own tool and data. Each rule
 * sits in :where(), so a tool's own CSS wins over it without a fight.
 */
const LIGHT = "--bg: #f2f2ef; --page: #e8e8e4; --liquid: #ffffff; --raised: #ffffff; --chip: #e3e3de; --ink: #101110; --ink2: #4b504b; --ink3: #5e635e; --line: rgba(16, 17, 16, 0.1); --accent: #14713f; --warn: #a8471f; --bad: #8c2f2f; color-scheme: light;";
const DARK = "--bg: #0a0b0a; --page: #060706; --liquid: #171917; --raised: #2e322e; --chip: #1f221f; --ink: #eaeee9; --ink2: #a0a6a0; --ink3: #888e88; --line: rgba(234, 238, 233, 0.12); --accent: #74d9a0; --warn: #e08b62; --bad: #d9736f; color-scheme: dark;";

export const CONNECT_CSS = `:root { ${LIGHT} --ease: cubic-bezier(0.32, 0.9, 0.3, 1); --mono: ui-monospace, "SF Mono", Menlo, monospace; }
:root[data-theme="dark"] { ${DARK} }
@media (prefers-color-scheme: dark) { :root:not([data-theme="light"]) { ${DARK} } }
:where(*, *::before, *::after) { box-sizing: border-box; }
:where(html) { background: var(--chip); color: var(--ink); font: 13.5px/1.45 -apple-system, BlinkMacSystemFont, "SF Pro Text", ui-sans-serif, system-ui, sans-serif; letter-spacing: -0.005em; -webkit-font-smoothing: antialiased; }
:where(body) { margin: 0; padding: 16px; }
:where(h1) { margin: 0 0 12px; font-size: 17px; font-weight: 600; }
:where(h2) { margin: 0 0 10px; font-size: 14px; font-weight: 600; }
:where(h3, h4) { margin: 0 0 8px; font-size: 11.5px; font-weight: 500; color: var(--ink3); }
:where(p) { margin: 0 0 10px; color: var(--ink2); }
:where(small, .muted) { font-size: 11.5px; color: var(--ink3); }
:where(a) { color: var(--accent); text-decoration: none; }
:where(a:hover) { text-decoration: underline; }
:where(code, pre, kbd) { font-family: var(--mono); font-size: 12px; }
:where(pre) { margin: 0 0 10px; padding: 10px 12px; border-radius: 10px; background: var(--liquid); overflow-x: auto; }
:where(hr) { border: 0; border-top: 1px solid var(--line); margin: 14px 0; }
:where(:focus-visible) { outline: 2px solid var(--accent); outline-offset: 2px; }
:where(button) { padding: 4px 12px; border-radius: 13px; border: 1px solid var(--line); background: none; color: var(--ink2); font: inherit; font-size: 11.5px; white-space: nowrap; cursor: pointer; transition: color 0.18s var(--ease), border-color 0.18s var(--ease); }
:where(button:hover) { color: var(--accent); border-color: var(--accent); }
:where(button.primary, button[type="submit"]) { border-color: var(--ink); background: var(--ink); color: var(--bg); }
:where(button.primary:hover, button[type="submit"]:hover) { color: var(--bg); opacity: 0.86; }
:where(button:disabled) { opacity: 0.4; cursor: default; }
:where(input:not([type="checkbox"], [type="radio"]), select, textarea) { height: 32px; padding: 0 10px; border-radius: 9px; border: 1px solid var(--line); background: var(--liquid); color: var(--ink); font: inherit; font-size: 13px; transition: border-color 0.2s var(--ease); }
:where(textarea) { height: auto; min-height: 80px; padding: 8px 10px; resize: vertical; }
:where(input:focus, select:focus, textarea:focus) { outline: none; border-color: var(--accent); }
:where(input::placeholder, textarea::placeholder) { color: var(--ink3); }
:where(input[type="checkbox"], input[type="radio"]) { accent-color: var(--accent); }
:where(label) { font-size: 11.5px; color: var(--ink3); }
:where(form) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; margin: 0 0 12px; }
:where(table) { width: 100%; border-collapse: collapse; margin: 0 0 12px; }
:where(th) { padding: 6px 10px; text-align: left; font-size: 11.5px; font-weight: 500; color: var(--ink3); border-bottom: 1px solid var(--line); }
:where(td) { padding: 8px 10px; border-bottom: 1px solid var(--line); }
:where(ul, ol) { margin: 0 0 10px; padding-left: 18px; }
:where(ul.list, ol.list) { padding: 0; list-style: none; }
:where(.list > li) { padding: 8px 2px; border-bottom: 1px solid var(--line); }
:where(.list > li:last-child) { border-bottom: 0; }
:where(.card, article) { padding: 10px 12px; border-radius: 12px; border: 1px solid var(--line); background: var(--liquid); }
:where(.columns) { display: grid; grid-template-columns: repeat(auto-fit, minmax(170px, 1fr)); gap: 12px; }
:where(.stack) { display: flex; flex-direction: column; gap: 8px; margin: 0 0 10px; padding: 0; list-style: none; }
:where(.row) { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
:where(.spread) { justify-content: space-between; }
:where(.row.spread > :first-child:not(:last-child)) { flex: 1 1 0; min-width: 0; overflow-wrap: anywhere; }
:where(.count) { font-size: 11.5px; color: var(--ink3); font-variant-numeric: tabular-nums; }
`;

/*
 * window.connect, the same in the Connect window and in a harness's host. Each
 * place gives it a way to call the tool, a way to read the tool's own data and
 * events, and a way to hear that something changed; the kit adds the rest:
 * call, query, kv, events, live, watch (a read kept up to date, as
 * { data, pending, error }), on (each new event of this tool) and theme.
 */
export const KIT_CORE = `(place) => {
  const heard = new Set(); let listening = false;
  const changed = () => { for (const fn of [...heard]) fn(); };
  const live = (fn) => { heard.add(fn); if (!listening) { listening = true; place.listen(changed); } return () => heard.delete(fn); };
  const read = (ask) => place.read(ask);
  window.connect = {
    call: async (input = {}, action) => { try { return await place.call(input, action); } finally { setTimeout(changed); } },
    query: async (sql, ...params) => (await read({ sql, params })).rows,
    kv: async (key) => (await read({ key })).value,
    events: async (after = -1) => read({ events: after }),
    live,
    watch: (reader, onState) => {
      let state = { data: undefined, pending: true }; let turn = 0;
      const run = async () => { const mine = ++turn; try { const data = await reader(); if (mine === turn) onState(state = { data, pending: false }); } catch (error) { if (mine === turn) onState(state = { data: state.data, pending: false, error: String(error && error.message || error) }); } };
      run(); return live(run);
    },
    on: (onEvent) => {
      let after; let chain = Promise.resolve();
      const pull = () => { chain = chain.then(async () => { const got = await read({ events: after === undefined ? -1 : after }); if (after !== undefined) for (const event of got.events) onEvent(event); after = got.last; if (got.events.length > 0 && after !== undefined) pull(); }).catch(() => {}); };
      pull(); return live(pull);
    },
    theme: () => document.documentElement.dataset.theme || (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light"),
  };
}`;

/* The window's place: paths relative to the screen's session, and the theme the Connect window shows. */
export const CONNECT_JS = `(() => {
  if (window.connect !== undefined) return;
  const theme = (value) => { if (value === "light" || value === "dark") document.documentElement.dataset.theme = value; else delete document.documentElement.dataset.theme; };
  theme(new URLSearchParams(location.search).get("theme"));
  addEventListener("message", (event) => { if (event.source === parent && event.data !== null && typeof event.data === "object" && typeof event.data.connectTheme === "string") theme(event.data.connectTheme); });
  const root = "/" + location.pathname.split("/")[1] + "/_connect/";
  const post = async (path, body) => {
    const response = await fetch(root + path, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
    const answer = await response.json();
    if (!response.ok) throw new Error(answer.message || "Connect refused this.");
    return answer;
  };
  (${KIT_CORE})({
    call: async (input, action) => {
      const ran = await post("call", action === undefined ? { input } : { input, action });
      if (ran.status !== "completed") throw new Error(ran.message || "The run did not finish.");
      if (ran.result === undefined) return undefined;
      try { return JSON.parse(ran.result); } catch { return ran.result; }
    },
    read: (ask) => post(ask.key !== undefined ? "kv" : ask.events !== undefined ? "events" : "query", ask),
    listen: (fn) => { const source = new EventSource(root + "live"); source.addEventListener("changed", () => fn()); },
  });
})();
`;

/** An HTML file with `kit` first in its head, so the tool's own CSS comes after. */
export const firstInHead = (html: string, kit: string): string => {
  const at = /<head(?=[\s>])[^>]*>/i.exec(html) ?? /<html(?=[\s>])[^>]*>/i.exec(html) ?? /<!doctype[^>]*>/i.exec(html);
  const index = at === null ? 0 : at.index + at[0].length;
  return `${html.slice(0, index)}${kit}${html.slice(index)}`;
};
/** An HTML file of the screen with connect.css and connect.js first in its head. */
export const withKit = (html: string, session: string): string =>
  firstInHead(html, `<link rel="stylesheet" href="/${session}/_connect/connect.css"><script src="/${session}/_connect/connect.js"></script>`);
