import type { Health } from "../data/types";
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
      {off ? <p className="line">{off}</p> : null}
      <section>
        <h2>Account</h2>
        <div className="list">
          <div className="set" data-find="set-account">{ICONS.who}<span>{account?.label ?? "Enclavis account"}</span>{button(account, "Open")}</div>
        </div>
      </section>
      <section>
        <h2>Connect service</h2>
        <div className="list">
          <div className="set" data-find="set-service">{ICONS.power}<span>{SERVICE[health]}</span>
            {button(restart, "Restart")}
            {button(power, power?.start ? "Start" : "Stop", power?.start ? "main" : "danger")}
          </div>
          <div className="set" data-find="set-updates">{ICONS.fresh}<span>Updates</span>{button(update, "Check for updates")}</div>
          {remove ? <div className="set" data-find="set-remove">{ICONS.bin}<span>Remove Connect from this Mac</span>{button(remove, "Remove Connect", "danger")}</div> : null}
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
        <h2>Diagnostics</h2>
        <div className="list">
          <div className="set" data-find="set-diagnostics">{ICONS.doctor}<span>Health checks and the support file</span>{button(diagnostics, "Open diagnostics")}</div>
        </div>
      </section>
    </div>
  );
}
