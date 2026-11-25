import { useEffect, useState } from "react";

import type { CommandLineV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { Health } from "../data/types";
import { useHolds } from "../product-control/Holds";
import type { Action } from "../flows/lifecycle";
import { ICONS } from "./icons";
import { Switch } from "./Switch";
import { APPEARANCES, useAppearance } from "./theme";
import { useTouchId } from "./touchId";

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
      <button type="button" className="btn" disabled={!Number.isInteger(wanted) || wanted < 1024 || wanted > 65535 || wanted === (port.next ?? port.now)} onClick={() => void save()}>Save</button>
    </div>
  );
}

/** Puts connect and enclavis-connect in ~/.local/bin, or takes them away. Linking takes the Connect window. */
function CommandLine({ off }: { off?: string }) {
  const holds = useHolds();
  const [read, setRead] = useState<CommandLineV1>();
  const [refused, setRefused] = useState<string>();
  const ready = holds !== null;
  useEffect(() => { if (holds) void holds.commandLine().then(setRead, () => undefined); }, [ready]);
  if (!holds || read === undefined || read.state === "no_app") return null;
  const change = async (op: "link" | "remove") => { setRefused(await holds.changeCommandLine(op)); setRead(await holds.commandLine()); };
  const linked = read.state === "linked";
  const line = refused ?? (!linked ? off ?? "Lets you run connect and enclavis-connect in Terminal."
    : read.onPath ? "connect and enclavis-connect work in a new Terminal window."
    : <>Your shell does not look in ~/.local/bin. Add this line to {read.profile}: <code>{read.line}</code></>);
  return (
    <div className="set" data-find="set-command">{ICONS.agents}<span id="set-command">Command line tool<small>{line}</small></span>
      {linked ? <button type="button" className="btn" onClick={() => void change("remove")}>Remove</button>
        : <button type="button" className="btn" aria-disabled={off ? true : undefined} title={off} onClick={() => { if (!off) void change("link"); }}>Add to PATH</button>}
    </div>
  );
}

/** Everything the old corner menu held, as one page of settings. Each row runs
 *  the same action the menu row ran, so its guards and its flows are unchanged. */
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
  const update = find((a) => a.update === true);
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
    <div className="panel settings" key="settings">
      <div className="body-top"><h3 tabIndex={-1}>Settings</h3></div>
      <section>
        <h2>Account</h2>
        <div className="list">
          <div className="set" data-find="set-account">{ICONS.who}<span>{account?.label ?? "Enclavis account"}</span>{button(account, "Open")}</div>
        </div>
      </section>
      <section>
        <h2>Appearance</h2>
        <div className="list">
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
      <section>
        <h2>Approvals</h2>
        <div className="list">
          <div className="set" data-find="set-touch">{ICONS.touch}<span id="set-touch">Touch ID for approvals<small>{touch?.off ?? "Asks for Touch ID before a yes counts."}</small></span>
            <Switch aria-labelledby="set-touch" checked={touchId === true} disabled={!!touch?.off || touchId === undefined} onCheckedChange={() => flipTouchId()} />
          </div>
        </div>
      </section>
      <section>
        <h2>Connect service</h2>
        <div className="list">
          <div className="set" data-find="set-service">{ICONS.power}<span>{SERVICE[health]}{power?.off ? <small>{power.off}</small> : null}</span>
            {button(restart, "Restart")}
            {button(power, power?.start ? "Start" : "Stop", power?.start ? "main" : "danger")}
          </div>
          <HarnessPort />
          <CommandLine off={off} />
          <div className="set" data-find="set-updates">{ICONS.fresh}<span>Updates{update?.off ? <small>{update.off}</small> : null}</span>{button(update, "Check for updates")}</div>
          {remove ? <div className="set" data-find="set-remove">{ICONS.bin}<span>Remove Connect from this Mac</span>{button(remove, "Remove Connect", "danger")}</div> : null}
        </div>
      </section>
      <section>
        <h2>Diagnostics</h2>
        <div className="list">
          <div className="set" data-find="set-diagnostics">{ICONS.doctor}<span>Health checks and the support file</span>{button(diagnostics, "Open diagnostics")}</div>
        </div>
      </section>
    </div>
  );
}
