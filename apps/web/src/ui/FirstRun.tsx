import type { SetUpLineV1 } from "../../../../packages/connect/src/contracts/set-up";
import { agentFace } from "../data/agents";
import { PROVIDERS } from "../data/places";
import { THIS_MAC } from "../data/platform";
import type { Attend } from "../data/types";
import type { Option } from "../flows/types";
import { flip, setUpNow, ticked, useSetUp, type SetUpView } from "../product-control/setup-run";
import { Checkbox } from "./Checkbox";
import { markIn } from "./icons";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./Menu";

const KIND: Record<SetUpLineV1["kind"], string> = { model: "Model", harness: "Harness", server: "Tool server", skill: "Skill", plugin: "Plugin" };
const PLANS = PROVIDERS.filter((place) => place.signIn && place.plan);

const word = (line: SetUpLineV1, on: boolean): readonly [string, string] => {
  if (line.state === "todo") return on ? ["New", "state"] : ["Left off", "state off"];
  if (line.state === "working") return ["Working", "state idle"];
  if (line.state === "done") return [line.kind === "harness" ? "Attached" : "Added", "state"];
  if (line.state === "skipped") return line.said?.startsWith("Already") ? [line.kind === "harness" ? "Attached" : "In Connect", "state idle"] : ["Not supported", "state off"];
  return [line.state === "failed" ? "Failed" : "Needs you", "state warn"];
};

/** What the set up left for the person, as Needs you items with one button each. */
export const setUpWants = (view: SetUpView, hasModel: boolean, attached: (agentId: string) => boolean): Attend[] => view.phase !== "settled" ? [] : view.lines.flatMap((line): Attend[] => {
  if (line.state !== "failed" && line.state !== "needs_person") return [];
  if (line.agentId && attached(line.agentId)) return [];
  /* With no model yet, the card itself offers the sign in and the key. */
  if (line.need === "model" && !hasModel) return [];
  const face = line.kind === "harness" ? agentFace(line.label) : { icon: "connections" };
  const again = line.state === "failed" || line.need === "window" || line.need === "model";
  return [{
    id: `setup:${line.id}`, title: line.state === "failed" ? `${line.label} did not set up` : `${line.label} needs you`, body: line.said ?? "Connect could not do this by itself.",
    level: line.state === "failed" ? "Blocked" : "Waiting",
    ...(again ? { act: "Try again" } : line.signIn ? { act: "Open Models", to: { open: "models" } } : { act: "Open Harnesses", to: { open: "agents" } }),
    ...face,
  }];
});

/** The first run card: what Connect found here, ticked, and one button that sets it all up. */
export function FirstRun({ hasModel, onPlace, onKey, onFind, onRefresh }: {
  hasModel: boolean;
  /** Opens the sign in for one plan. */
  onPlace: (option: Option) => void;
  /** Opens the provider list to paste a key. */
  onKey: () => void;
  onFind: () => void;
  onRefresh?: () => unknown;
}) {
  const view = useSetUp();
  const running = view.phase === "running";
  const picked = view.lines.filter((line) => ticked(line, view.flips));
  const harness = view.lines.some((line) => line.kind === "harness");
  /* No model in Connect and none ticked or on its way: the card offers the sign in and the key. */
  const needsModel = !hasModel && !view.lines.some((line) => line.kind === "model" && (line.state === "done" || line.state === "working" || ticked(line, view.flips)));
  const setUp = running || view.lines.some((line) => line.state === "todo");
  const lead = view.phase === "idle" || view.phase === "finding" ? `Looking at ${THIS_MAC}…`
    : view.error ?? (setUp && !picked.length && !running ? `Nothing is ticked. ${needsModel ? "Add a model to start, or tick a line to set it up." : "Tick what you want Connect to set up."}`
      : `${view.lines.length ? `Connect found these on ${THIS_MAC}.` : `Connect found nothing on ${THIS_MAC}.`}${needsModel ? " Add a model to start." : ""}`);
  const choose = needsModel && !running && view.phase !== "finding";
  /* One ink button: Set up while it has work, else the sign in. */
  const inkSetUp = picked.length > 0 || running || !choose;
  return (
    <section aria-label="Set up">
      <h2>Set up Connect</h2>
      <p className="imports-lead" id="set-up-said" role="status">{lead}</p>
      {view.lines.length ? (
        <ul className="rows imports">{view.lines.map((line) => {
          const on = ticked(line, view.flips);
          const [said, tone] = word(line, on);
          const note = line.state === "needs_person" || line.state === "failed" ? line.said : line.note;
          return <li key={line.id} className={line.state === "todo" ? undefined : "shut"}><label>
            <Checkbox checked={line.state === "todo" ? on : line.state !== "skipped" || line.said?.startsWith("Already") === true} disabled={line.state !== "todo" || running} onCheckedChange={(checked) => flip(line.id, checked === true)} aria-label={line.label} />
            <span className="what"><h4 title={line.label}>{line.label}</h4>{note ? <span className="note" title={note}>{note}</span> : null}</span>
            <span className="note used-by">{KIND[line.kind]}</span>
            <span className={tone}>{said}</span>
          </label></li>;
        })}</ul>
      ) : null}
      {setUp || choose ? (
        <div className="acts set-up-acts">
          {setUp ? <button type="button" className={`btn${inkSetUp ? " main" : ""}`} disabled={running || !picked.length} aria-describedby="set-up-said" onClick={() => void setUpNow(onRefresh)}>{running ? "Setting up…" : picked.length > 1 ? "Set up all" : "Set up"}</button> : null}
          {choose ? <>
            <Menu>
              <MenuTrigger asChild><button type="button" className={`btn${inkSetUp ? "" : " main"}`}>Sign in with a plan</button></MenuTrigger>
              <MenuContent side="bottom" align="start">
                {PLANS.map((place) => <MenuItem key={place.name} onSelect={() => onPlace(place as unknown as Option)}>{markIn(place)}<span>{place.plan}</span></MenuItem>)}
              </MenuContent>
            </Menu>
            <button type="button" className="btn" onClick={onKey}>Paste a key</button>
            {harness ? null : <button type="button" className="btn" onClick={onFind}>Find a harness</button>}
          </> : null}
        </div>
      ) : null}
    </section>
  );
}
