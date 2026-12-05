import { homeCount } from "../data/world";
import type { Health, SectionKey, World } from "../data/types";
import { useHolds } from "../product-control/Holds";
import { ICONS } from "./icons";
import { Mark } from "./Mark";
import { Switch } from "./Switch";

/** Every page the sidebar opens, in the order it lists them. Home is null. */
export const PAGES: readonly { key: string | null; label: string; icon: string; count?: SectionKey; also?: string }[] = [
  { key: null, label: "Home", icon: "home" },
  { key: "models", label: "Models", icon: "models", count: "models" },
  { key: "agents", label: "Harnesses", icon: "agents", count: "agents" },
  { key: "connections", label: "Connections", icon: "connections", count: "connections" },
  { key: "skills", label: "Skills", icon: "skills", count: "skills" },
  { key: "built", label: "Built tools", icon: "tools" },
  { key: "activity", label: "Activity", icon: "activity" },
  { key: "brain", label: "Brain", icon: "layers" },
  { key: "trust", label: "Permissions", icon: "trust", also: "trust" },
];
export const LOW_PAGES: readonly { key: string; label: string; icon: string }[] = [
  { key: "usage", label: "Usage", icon: "usage" },
  { key: "settings", label: "Settings", icon: "gear" },
];
/** Pages reached from another page, and the sidebar item they belong under. */
// Search opens with Command K on a Mac and Control K elsewhere, so the hint names the key this computer has.
const MAC = typeof navigator !== "undefined" && navigator.userAgent.includes("Mac");
const UNDER: Record<string, string> = { packages: "skills", "add-connection": "connections", "add-provider": "models", account: "settings", diagnostics: "settings", attention: "" };

const stateOf = (health: Health, paused: boolean, offline: boolean): { word: string; dot: string } =>
  health === "Stopped" ? { word: "Stopped", dot: "off" }
    : health === "Starting" || health === "Recovering" ? { word: health, dot: "off" }
      : paused ? { word: "Paused", dot: "off" }
        : health === "Needs attention" ? { word: "Needs attention", dot: "warn" }
          : offline ? { word: "Running, offline", dot: "warn" } : { word: "Running", dot: "" };

/** The one way around Connect: every page by name, the search over everything,
 *  and the Pause switch, which stays in reach on every page. */
export function Sidebar({ world, open, health, offline, still, onGo, onFind, onSeek }: {
  world: World;
  open: string | null;
  health: Health;
  offline: boolean;
  still: boolean;
  onGo: (key: string | null) => void;
  onFind: () => void;
  onSeek: () => void;
}) {
  const holds = useHolds();
  const paused = holds?.paused === true;
  const at = open === null ? null : UNDER[open] ?? open;
  const state = stateOf(health, paused, offline);
  const item = (key: string | null, label: string, icon: string, count?: number) => (
    <button
      key={label} type="button" className="side-item"
      aria-current={at === key ? "page" : undefined}
      onClick={() => onGo(key)}
    >
      {ICONS[icon]}<span>{label}</span>{count === undefined ? null : <span className="side-n num">{count}</span>}
    </button>
  );
  return (
    <nav className="side" aria-label="Connect">
      <div className="side-brand">
        <Mark size={26} still={still} />
        <b>Enclavis<small>Connect</small></b>
      </div>
      {PAGES.map((page) => item(page.key, page.label, page.icon, page.count ? homeCount(world, page.count) : undefined))}
      <div className="side-gap" />
      <button type="button" className="side-find" onClick={onFind} aria-label={MAC ? "Search, Command K" : "Search, Control K"} aria-keyshortcuts={MAC ? "Meta+K" : "Control+K"}>
        {ICONS.find}<span>Search</span><kbd>{MAC ? "⌘K" : "Ctrl K"}</kbd>
      </button>
      {LOW_PAGES.map((page) => item(page.key, page.label, page.icon))}
      <div className="side-foot" data-find="pause">
        <span className={`side-dot ${state.dot}`} aria-hidden="true" />
        <span className="side-lab" id="side-pause">Pause Connect
          {state.dot === "warn" && health === "Needs attention"
            ? <button type="button" className="side-why" onClick={onSeek}>{state.word}</button>
            : <small>{state.word}</small>}
        </span>
        <Switch
          aria-labelledby="side-pause" checked={paused}
          disabled={!holds || health === "Stopped"}
          onCheckedChange={(on) => void holds?.pause(on)}
        />
      </div>
    </nav>
  );
}
