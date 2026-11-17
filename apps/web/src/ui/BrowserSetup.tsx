import { useEffect, useMemo, useState } from "react";

import type { BrowserStatusV1 } from "../../../../packages/connect/src/contracts/browser-setup";
import { createControlTransport } from "../product-control";
import { Deeds, type Deed } from "./Deeds";
import { Face } from "./Cluster";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./Menu";

const WORD: Record<BrowserStatusV1["state"], string> = {
  not_set_up: "Not set up", setting_up: "Setting up", enable: "One step left", pairing: "Pairing",
  connected: "Connected", offline: "Offline", unavailable: "Unavailable",
};
const TONE: Record<BrowserStatusV1["state"], string> = {
  not_set_up: " off", setting_up: " idle", enable: " warn", pairing: " idle", connected: "", offline: " off", unavailable: " warn",
};
const settling = new Set<BrowserStatusV1["state"]>(["setting_up", "enable", "pairing"]);

const lineOf = (status: BrowserStatusV1): string => {
  if (status.problem) return `${status.problem.reason}. ${status.problem.cause}. ${status.problem.fix}.`;
  if (status.state === "enable") return `Quit ${status.browser} and open it again. Then choose Enable extension.`;
  if (status.state === "not_set_up") return status.browsers.join(", ");
  return status.browser ?? "";
};

/** The Browser connection: set up, the one step left to the person, and where it stands. */
export function BrowserSetup() {
  const transport = useMemo(() => createControlTransport(), []);
  const [status, setStatus] = useState<BrowserStatusV1 | null>(null);
  const [working, setWorking] = useState(false);
  const ask = async (actionId: string, operation: "query" | "commit", input: Record<string, string> = {}) => {
    try { setStatus(await transport.action<BrowserStatusV1>({ schema: "connect.control.v1", actionId, operation, input })); } catch { /* the next read says where it stands */ }
  };
  const run = async (actionId: string, input?: Record<string, string>) => { setWorking(true); try { await ask(actionId, "commit", input); } finally { setWorking(false); } };
  useEffect(() => {
    void ask("browser.status", "query");
    const timer = setInterval(() => { void ask("browser.status", "query"); }, status && settling.has(status.state) ? 2_000 : 10_000);
    return () => clearInterval(timer);
  }, [transport, status?.state]);
  if (status === null) return null;

  const setUp = (name: string) => () => { void run("browser.setup", { browser: name }); };
  const deeds: Deed[] = [
    ...(status.state === "enable" ? [{ name: "Open Chrome Web Store", run: () => { void run("browser.open_store"); } }] : []),
    ...(status.setUp ? [{ name: "Remove", danger: true, run: () => { void run("browser.remove"); } }] : []),
  ];
  const start = status.setUp || status.browsers.length === 0 || working || status.state === "setting_up" ? null
    : status.browsers.length === 1 ? <button type="button" className="get" onClick={setUp(status.browsers[0]!)}>Set up</button>
      : (
        <Menu modal={false}>
          <MenuTrigger asChild><button type="button" className="get">Set up</button></MenuTrigger>
          <MenuContent align="end">{status.browsers.map((name) => <MenuItem key={name} onSelect={setUp(name)}>{name}</MenuItem>)}</MenuContent>
        </Menu>
      );
  const line = lineOf(status);
  return (
    <section className="shelf">
      <ul className="rows links">
        <li>
          <div className="row-face">
            <Face item={{ icon: "connections" }} />
            <div className="row-say"><h4>Browser</h4>{line ? <p title={line}>{line}</p> : null}</div>
          </div>
          <div className="row-end">
            <span className={`state${TONE[working ? "setting_up" : status.state]}`}>{WORD[working ? "setting_up" : status.state]}</span>
            {start}
            {deeds.length ? <Deeds of="Browser" list={deeds} /> : null}
          </div>
        </li>
      </ul>
    </section>
  );
}
