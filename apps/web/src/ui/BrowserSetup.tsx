import { useState } from "react";

import { askBrowser, BROWSER_TONE, BROWSER_WORD, browserLine, useBrowser } from "../product-control/browser";
import type { ProductIntent } from "../product-control";
import { Deeds, type Deed } from "./Deeds";
import { Face } from "./Cluster";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./Menu";

/** The Browser connection until it is paired: set up, the one step left to the person, and where it stands. */
export function BrowserSetup({ onIntent }: { onIntent?: ((intent: ProductIntent) => void) | undefined }) {
  const status = useBrowser();
  const [working, setWorking] = useState(false);
  if (status === null || status.paired) return null;

  const run = async (actionId: string, input?: Record<string, string>) => { setWorking(true); try { await askBrowser(actionId, "commit", input); } finally { setWorking(false); } };
  const setUp = (name: string) => () => { void run("browser.setup", { browser: name }); };
  const remove = () => {
    if (status.connectionId !== undefined && onIntent) onIntent({ kind: "disconnect", connectionId: status.connectionId, authorityId: "local", label: "Browser", browser: true });
    else void run("browser.remove");
  };
  const deeds: Deed[] = [
    ...(status.state === "enable" ? [{ name: "Open Chrome Web Store", run: () => { void run("browser.open_store"); } }] : []),
    ...(status.setUp ? [{ name: "Remove", danger: true, run: remove }] : []),
  ];
  const start = status.setUp || status.browsers.length === 0 || working || status.state === "setting_up" ? null
    : status.browsers.length === 1 ? <button type="button" className="get" onClick={setUp(status.browsers[0]!)}>Set up</button>
      : (
        <Menu modal={false}>
          <MenuTrigger asChild><button type="button" className="get">Set up</button></MenuTrigger>
          <MenuContent align="end">{status.browsers.map((name) => <MenuItem key={name} onSelect={setUp(name)}>{name}</MenuItem>)}</MenuContent>
        </Menu>
      );
  const line = browserLine(status);
  const state = working ? "setting_up" : status.state;
  return (
    <section className="shelf">
      <div className="shelf-top"><h4>Browser</h4></div>
      <ul className="rows links">
        <li>
          <div className="row-face">
            <Face item={{ icon: "browser" }} />
            <div className="row-say"><h4>Browser</h4>{line ? <p title={line}>{line}</p> : null}</div>
          </div>
          <div className="row-end">
            <span className={`state${BROWSER_TONE[state]}`}>{BROWSER_WORD[state]}</span>
            {start}
            {deeds.length ? <Deeds of="Browser" list={deeds} /> : null}
          </div>
        </li>
      </ul>
    </section>
  );
}
