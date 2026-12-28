import { useEffect, useState } from "react";

import type { CommandLineV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import { clock, dayName } from "../data/say";
import type { Health } from "../data/types";
import { useHolds, type LanStatus } from "../product-control/Holds";
import { onLan } from "../product-control/transport";
import type { Action } from "../flows/lifecycle";
import { ICONS } from "./icons";
import { Confirm } from "./AccountSheets";
import { Feedback } from "./Feedback";
import { PhoneSettings } from "./Phone";
import { FolderPath } from "./FolderPath";
import { CopyName } from "./Note";
import { Switch } from "./Switch";
import { APPEARANCES, useAppearance } from "./theme";
import { useTouchId } from "./touchId";
import { KEYCHAIN, MAC, THIS_MAC, YOUR_MAC } from "../data/platform";

const word = (choice: string): string => choice.charAt(0).toUpperCase() + choice.slice(1);
const SERVICE: Record<Health, string> = {
  Ready: "Connect is running", Starting: "Connect is starting", Stopped: "Connect is stopped",
  Recovering: "Connect is recovering", "Needs attention": "Connect needs attention",
};

/** The port harnesses reach Connect at. A new one takes effect when Connect restarts. */
function HarnessPort() {
  const holds = useHolds();
  const [port, setPort] = useState<{ readonly now?: number; readonly next?: number }>();
  const [typed, setTyped] = useState("");
  const [refused, setRefused] = useState<string>();
  const ready = holds !== null;
  useEffect(() => {
    if (!holds) return;
    void holds.harnessPort().then((read) => { setPort(read); setTyped(String(read.next ?? read.now ?? "")); }, () => undefined);
  }, [ready]);
  if (!holds || port === undefined) return null;
  const wanted = Number(typed);
  const save = async () => { setRefused(await holds.setHarnessPort(wanted)); setPort(await holds.harnessPort()); };
  const line = refused ?? (port.next !== undefined && port.next !== port.now ? `Restart Connect to use port ${port.next}. Then repair each harness.` : port.now === undefined ? "Connect picks a free port when it starts." : `Harnesses reach Connect at port ${port.now}.`);
  return (
    <div className="set" data-find="set-port">{ICONS.agents}<span id="set-port">Harness port<small>{line}</small></span>
      <input className="sched-num" type="number" min={1024} max={65535} aria-labelledby="set-port" value={typed} onChange={(event) => setTyped(event.target.value)} />
      <span className="act-row"><button type="button" className="btn" disabled={!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535 || wanted === (port.next ?? port.now)} onClick={() => void save()}>Save</button></span>
    </div>
  );
}

/** The person's own OpenTelemetry collector. Connect sends it a trace for each call and its log lines; header values stay in the keychain and never come back here. */
function Telemetry() {
  const holds = useHolds();
  const [now, setNow] = useState<Awaited<ReturnType<NonNullable<typeof holds>["telemetry"]>>>();
  const [address, setAddress] = useState("");
  const [headers, setHeaders] = useState("");
  const [said, setSaid] = useState<string>();
  const ready = holds !== null;
  const read = async () => { if (!holds) return; const next = await holds.telemetry(); setNow(next); setAddress(next.source === "setting" ? next.endpoint ?? "" : ""); setHeaders(""); };
  useEffect(() => { void read().catch(() => undefined); }, [ready]);
  if (!holds || now === undefined) return null;
  const save = async (setting: { endpoint: string; headers?: string } | null) => { setSaid(await holds.setTelemetry(setting)); await read(); };
  const test = async () => { setSaid((await holds.testTelemetry()).message); };
  const line = said ?? (now.source === "setting" ? `Connect sends a trace for each call, and its log lines, to ${now.endpoint}.${now.headersSaved ? ` Your headers are in ${KEYCHAIN}.` : ""}`
    : now.source === "environment" ? `Connect sends to ${now.endpoint}, set by OTEL_EXPORTER_OTLP_ENDPOINT. An address here replaces it.`
    : "Send each call's trace and logs to your own collector.");
  const typed = address.trim();
  return (
    <div className="set wrap" data-find="set-telemetry">{ICONS.doctor}<span id="set-telemetry">Traces and logs<small>{line}</small></span>
      <span className="changed quiet"><input className="sched-time grow" aria-label="Collector address" placeholder="http://localhost:4318" value={address} onChange={(event) => { setAddress(event.target.value); setSaid(undefined); }} spellCheck={false} autoComplete="off" />
      <input className="sched-time" type="password" aria-label="Headers" placeholder={now.headersSaved ? "Saved headers kept" : "Headers, as name=value"} value={headers} onChange={(event) => { setHeaders(event.target.value); setSaid(undefined); }} autoComplete="off" />
      <span className="act-row"><button type="button" className="btn" disabled={typed === "" || (typed === (now.source === "setting" ? now.endpoint : undefined) && headers === "")} onClick={() => void save({ endpoint: typed, ...(headers.trim() ? { headers: headers.trim() } : {}) })}>Save</button>
      {now.source !== "none" ? <button type="button" className="btn" onClick={() => void test()}>Send a test</button> : null}
      {now.source === "setting" ? <button type="button" className="btn" onClick={() => void save(null)}>Clear</button> : null}</span></span>
    </div>
  );
}

/** The local control API: the socket scripts on this Mac call, and the port with a key for scripts that cannot open a socket. Turning the port on and replacing its key take the Connect window; the key shows once. */
function ControlApi() {
  const holds = useHolds();
  const [socket, setSocket] = useState<string>();
  const [port, setPort] = useState<{ readonly on: boolean; readonly port?: number }>();
  const [key, setKey] = useState<string>();
  const [refused, setRefused] = useState<string>();
  const [asking, setAsking] = useState<"replace" | "off">();
  const ready = holds !== null;
  const reread = () => { if (holds) void holds.controlApi().then(setPort, () => undefined); };
  useEffect(() => { if (holds) { void holds.controlSocket().then(setSocket, () => undefined); reread(); } }, [ready]);
  if (!holds || socket === undefined) return null;
  const quoted = `'${socket.replaceAll("'", "'\\''")}'`;
  const change = async (op: "on" | "replace" | "off") => {
    const answer = await holds.changeControlApi(op);
    setRefused(answer.refused); setKey(answer.key); setAsking(undefined); reread();
  };
  const address = port?.port === undefined ? undefined : `http://127.0.0.1:${port.port}`;
  const line = refused ?? (key !== undefined ? "Copy the key now. Connect cannot show it again."
    : port?.on && address ? <>Scripts can also call <code>{address}</code> with the key as a bearer. Nothing beyond {THIS_MAC} can reach it.</>
    : "A keyed port for scripts that cannot open the socket.");
  return (
    <div className="set wrap" data-find="set-api">{ICONS.agents}<span id="set-api">Control API<small><FolderPath path={socket} className="acct-mono" /></small><small>Only {YOUR_MAC} user can open this socket.</small></span>
      <span className="act-row"><CopyName name={socket} label="Copy address" className="btn" />
        <CopyName name={`curl --unix-socket ${quoted} http://connect/v1/control/openapi.json`} label="Copy document command" className="btn" /></span>
      {port === undefined ? null : (
        <span className="changed quiet"><span className="grow" id="set-api-port">{line}</span>
          {key !== undefined ? <span className="act-row"><CopyName name={key} label="Copy key" className="btn" /><button type="button" className="btn" onClick={() => setKey(undefined)}>Done</button></span> : null}
          {port.on && key === undefined ? <button type="button" className="btn" onClick={() => setAsking("replace")}>Replace key</button> : null}
          <Switch aria-label="API port" checked={port.on} onCheckedChange={(on) => { if (on) void change("on"); else setAsking("off"); }} />
        </span>
      )}
      {asking === "off" ? <Confirm title="Turn off the API port?" say={`Scripts that use the key stop at once, and Connect removes the key from ${MAC ? "your keychain" : "its sealed file"}.`} act="Turn off" onConfirm={() => change("off")} onClose={() => setAsking(undefined)} /> : null}
      {asking === "replace" ? <Confirm title="Replace the key?" say="Scripts that use the current key stop at once. Connect shows the new key once." act="Replace key" onConfirm={() => change("replace")} onClose={() => setAsking(undefined)} /> : null}
    </div>
  );
}

/** The dashboard on other devices on the same network. Turning it on and pairing a device take the Connect window; turning it off and removing a device do not. A device only looks, approves and takes power away. */
function LanDashboard({ off }: { off?: string }) {
  const holds = useHolds();
  const [lan, setLan] = useState<LanStatus>();
  const [pairing, setPairing] = useState<{ readonly code: string; readonly link?: string }>();
  const [refused, setRefused] = useState<string>();
  const [asking, setAsking] = useState<"off" | LanStatus["devices"][number]>();
  const ready = holds !== null;
  const reread = () => { if (holds) void holds.lan().then(setLan, () => undefined); };
  useEffect(reread, [ready]);
  if (!holds || lan === undefined) return null;
  const change = async (input: Parameters<typeof holds.changeLan>[0]) => {
    const answer = await holds.changeLan(input);
    setRefused(answer.refused); setPairing(answer.code === undefined ? undefined : { code: answer.code, link: answer.links?.[0] }); setAsking(undefined); reread();
  };
  const seen = (at: string) => `${dayName(Date.parse(at))} at ${clock(Date.parse(at))}`;
  const line = refused ?? (pairing ? <>On the other device, open the link or type the code <code>{pairing.code}</code>. It works once, for five minutes. Before you type it, check that the browser shows this fingerprint: <code>{lan.fingerprint}</code></>
    : lan.on ? <>Open <code>{lan.addresses.join(" or ")}</code> on the other device. Check that the browser shows this fingerprint: <code>{lan.fingerprint}</code></>
    : off ?? "The browser warns the first time. Check the fingerprint here.");
  return (
    <div className="set wrap" data-find="set-lan">{ICONS.browser}<span id="set-lan">Local network<small>Devices on your network can look, approve and remove. Secrets and new access stay on {THIS_MAC}.</small></span>
      <span className="changed quiet"><span className="grow">{line}</span>
        {pairing ? <span className="act-row">{pairing.link ? <CopyName name={pairing.link} label="Copy link" className="btn" /> : null}<button type="button" className="btn" onClick={() => setPairing(undefined)}>Done</button></span> : null}
        {lan.on && !pairing ? <button type="button" className="btn" aria-disabled={off ? true : undefined} title={off} onClick={() => { if (!off) void change({ op: "pair" }); }}>Pair a device</button> : null}
        <Switch aria-label="Local network" checked={lan.on} disabled={!lan.on && !!off} onCheckedChange={(on) => { if (on) void change({ op: "on" }); else setAsking("off"); }} />
      </span>
      {lan.devices.map((device) => (
        <span key={device.deviceId} className="changed quiet"><span className="grow">{device.name}<small>Paired {seen(device.pairedAt)}. Last seen {seen(device.lastSeenAt)}.</small></span>
          <button type="button" className="btn" onClick={() => setAsking(device)}>Remove</button>
        </span>
      ))}
      {asking === "off" ? <Confirm title="Turn off the local network?" say="Devices on your network lose the dashboard at once. Paired devices stay paired for next time." act="Turn off" onConfirm={() => change({ op: "off" })} onClose={() => setAsking(undefined)} /> : null}
      {asking !== undefined && asking !== "off" ? <Confirm title={`Remove ${asking.name}?`} say="It loses the dashboard at once. To use it again, pair it again." act="Remove" onConfirm={() => change({ op: "remove", deviceId: asking.deviceId })} onClose={() => setAsking(undefined)} /> : null}
    </div>
  );
}

/** Puts connect and enclavis-connect in ~/.local/bin, adds the line that makes the shell look there, or takes both away. Adding takes the Connect window. */
function CommandLine({ off }: { off?: string }) {
  const holds = useHolds();
  const [read, setRead] = useState<CommandLineV1>();
  const [refused, setRefused] = useState<string>();
  const ready = holds !== null;
  useEffect(() => { if (holds) void holds.commandLine().then(setRead, () => undefined); }, [ready]);
  if (!holds || read === undefined || read.state === "no_app") return null;
  const change = async (op: "link" | "shell" | "remove") => { setRefused(await holds.changeCommandLine(op)); setRead(await holds.commandLine()); };
  const linked = read.state === "linked";
  const shell = linked && !read.onPath;
  const line = refused !== undefined ? shell ? <>{refused} <code>{read.line}</code></> : refused : (!linked ? off ?? (MAC ? "Lets you run connect and enclavis-connect in Terminal." : "Lets you run connect and enclavis-connect in a terminal.")
    : read.added ? `Connect added one line to ${read.profile} so your shell looks in ~/.local/bin. Open a new ${MAC ? "Terminal" : "terminal"} window to use connect.`
    : read.onPath ? `connect and enclavis-connect work in a new ${MAC ? "Terminal" : "terminal"} window.`
    : read.canAdd ? `Your shell does not look in ~/.local/bin yet. Connect can add one line to ${read.profile}.`
    : <>Your shell does not look in ~/.local/bin. Add this line to {read.profile}: <code>{read.line}</code></>);
  return (
    <div className="set" data-find="set-command">{ICONS.agents}<span id="set-command">Command line tool<small>{line}</small></span>
      <span className="act-row">{shell && read.canAdd && refused === undefined ? <button type="button" className="btn" aria-disabled={off ? true : undefined} title={off} onClick={() => { if (!off) void change("shell"); }}>Add to my shell</button> : null}
      {shell && (!read.canAdd || refused !== undefined) ? <CopyName name={read.line} label="Copy line" className="btn" /> : null}
      {linked ? <button type="button" className="btn" onClick={() => void change("remove")}>Remove</button>
        : <button type="button" className="btn" aria-disabled={off ? true : undefined} title={off} onClick={() => { if (!off) void change("link"); }}>Add to PATH</button>}</span>
    </div>
  );
}

/** Harness updates: Connect updates each harness by itself, to any release from the oldest version it has proved. On until the person turns it off. */
function HarnessUpdates() {
  const holds = useHolds();
  const [on, setOn] = useState<boolean>();
  const [refused, setRefused] = useState<string>();
  const ready = holds !== null;
  useEffect(() => { if (holds) void holds.harnessUpdates().then(setOn, () => undefined); }, [ready]);
  if (!holds || on === undefined) return null;
  const flip = async (next: boolean) => { setRefused(await holds.setHarnessUpdates(next)); setOn(await holds.harnessUpdates()); };
  const line = refused ?? (on ? "Once a day, Connect updates each harness to its newest release. It waits while a harness runs, and shows each update in Activity." : "Harnesses stay on the version they have until you update them.");
  return (
    <div className="set" data-find="set-harness-updates">{ICONS.fresh}<span>Harness updates<small>{line}</small></span>
      <Switch aria-label="Harness updates" checked={on} onCheckedChange={(next) => void flip(next)} />
    </div>
  );
}

/** Everything the old corner menu held, as one page of settings. Each row runs
 *  the same action the menu row ran, so its guards and its flows are unchanged. */
/** The Updates row: Check for updates, what Connect kept from before updates, and one step to the other service
 *  version it keeps. Settings and the companion both show it, so one check leads to one update sheet. */
export function Updates({ actions, onAction }: { actions: readonly Action[]; onAction: (action: Action) => void }) {
  const update = actions.find((a) => a.update === true);
  const off = update?.off;
  const hostOff = actions.find((a) => a.run === "Restart Connect")?.off;
  const holds = useHolds();
  const [state, setState] = useState<Awaited<ReturnType<NonNullable<typeof holds>["updates"]>>>();
  const [asking, setAsking] = useState<string>();
  const [refused, setRefused] = useState<string>();
  const reread = () => { void holds?.updates().then(setState, () => undefined); };
  useEffect(reread, [holds !== null]);
  const other = state?.other ?? undefined;
  const kept = state?.kept.length ? `Kept from before updates: ${state.kept.map((item) => `${item.version} from ${dayName(Date.parse(item.at))}`).join(", ")}` : undefined;
  const line = refused ?? other?.refused ?? off ?? kept;
  const go = other === undefined ? "" : `${other.newer ? "Move to" : "Go back to"} ${other.version}`;
  const blocked = other?.refused ?? hostOff;
  return (
    <div className="set" data-find="set-updates">{ICONS.fresh}<span>Updates{line ? <small>{line}</small> : null}</span>
      <span className="act-row">{other ? <button type="button" className="btn" aria-disabled={blocked ? true : undefined} title={blocked} onClick={() => { if (!blocked) setAsking(other.version); }}>{go}</button> : null}
        {update ? <button type="button" className="btn" aria-disabled={off ? true : undefined} title={off} onClick={() => { if (!off) onAction(update); }}>Check for updates</button> : null}</span>
      {asking && asking === other?.version && !blocked ? <Confirm title={`${go}?`} say={`The background service restarts on version ${asking}. Work in progress may stop. This keeps the installed app and uses your current data. A newer service may upgrade the database and prevent switching back.`} act={go} onConfirm={async () => { setRefused(await holds?.switchVersion(asking)); setAsking(undefined); reread(); }} onClose={() => setAsking(undefined)} /> : null}
    </div>
  );
}

export function Settings({ actions, health, onAction }: {
  actions: readonly Action[];
  health: Health;
  onAction: (action: Action) => void;
}) {
  const [appearance, setAppearance] = useAppearance();
  const [touchId, flipTouchId] = useTouchId();
  const find = (test: (action: Action) => boolean) => actions.find(test);
  const account = find((a) => a.go === "account");
  const power = find((a) => a.start === true || a.run === "Stop Connect");
  const restart = find((a) => a.run === "Restart Connect");
  const touch = find((a) => a.touchId === true);
  const diagnostics = find((a) => a.go === "diagnostics");
  const remove = find((a) => a.run === "Remove Connect");
  const off = actions.find((a) => a.off)?.off;
  const button = (action: Action | undefined, label: string, kind = "") => action ? (
    <button
      type="button" className={`btn${kind ? ` ${kind}` : ""}`}
      aria-disabled={action.off ? true : undefined}
      title={action.off}
      onClick={() => { if (!action.off) onAction(action); }}
    >{label}</button>
  ) : null;
  return (
    <div className="panel settings act-col" key="settings">
      <div className="body-top"><h3 tabIndex={-1}>Settings</h3></div>
      <section className="act-col">
        <h2>Account</h2>
        <div className="list act-col">
          <div className="set" data-find="set-account">{ICONS.who}<span>{account?.label ?? "Enclavis account"}</span><span className="act-row">{button(account, "Open")}</span></div>
        </div>
      </section>
      <section className="act-col">
        <h2>Appearance</h2>
        <div className="list act-col">
          <div className="set" data-find="set-theme">{ICONS.appearance}<span>Theme</span>
            <div className="seg" role="radiogroup" aria-label="Appearance">
              {APPEARANCES.map((choice) => (
                <button
                  key={choice} type="button" role="radio" aria-checked={appearance === choice}
                  aria-selected={appearance === choice} onClick={() => setAppearance(choice)}
                >{word(choice)}</button>
              ))}
            </div>
          </div>
        </div>
      </section>
      <section className="act-col">
        <h2>Approvals</h2>
        <div className="list act-col">
          <div className="set" data-find="set-touch">{ICONS.touch}<span id="set-touch">Touch ID for approvals<small>{touchId === null ? "Touch ID needs a Mac. Here you approve in this window." : touch?.off ?? "Asks for Touch ID before a yes counts."}</small></span>
            {touchId === null ? null : <Switch aria-labelledby="set-touch" checked={touchId === true} disabled={!!touch?.off || touchId === undefined} onCheckedChange={() => flipTouchId()} />}
          </div>
        </div>
      </section>
      <section className="act-col">
        <h2>Connect service</h2>
        <div className="list act-col">
          <div className="set" data-find="set-service">{ICONS.power}<span>{SERVICE[health]}{power?.off ? <small>{power.off}</small> : null}</span>
            <span className="act-row">{button(restart, "Restart")}
              {button(power, power?.start ? "Start" : "Stop", power?.start ? "main" : "danger")}</span>
          </div>
          <HarnessPort />
          <CommandLine off={off} />
          <ControlApi />
          <LanDashboard off={off} />
          <Updates actions={actions} onAction={onAction} />
          <HarnessUpdates />
          {remove ? <div className="set" data-find="set-remove">{ICONS.bin}<span>Remove Connect from {THIS_MAC}</span><span className="act-row">{button(remove, "Remove Connect", "danger")}</span></div> : null}
        </div>
      </section>
      {onLan() ? null : <PhoneSettings />}
      <section className="act-col">
        <h2>Diagnostics</h2>
        <div className="list act-col">
          <div className="set" data-find="set-diagnostics">{ICONS.doctor}<span>Health checks</span><span className="act-row">{button(diagnostics, "Open diagnostics")}</span></div>
          <Telemetry />
          {onLan() ? null : <Feedback />}
        </div>
      </section>
    </div>
  );
}
