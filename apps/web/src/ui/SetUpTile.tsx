import type { ReactNode } from "react";

import type { SetUpLineV1 } from "../../../../packages/connect/src/contracts/set-up";
import { agentFace } from "../data/agents";
import { PROVIDERS } from "../data/places";
import { Face } from "./Cluster";
import { ICONS } from "./icons";

/* The face a found line wears: the provider's mark for a model, the harness's own for a
   harness, else the icon of the set it joins. */
const faceOf = (line: SetUpLineV1): Parameters<typeof Face>[0]["item"] => {
  if (line.kind === "harness") return agentFace(line.label);
  if (line.kind === "model") return PROVIDERS.find((place) => line.signIn ? place.signIn === line.signIn.profile || place.name === line.signIn.provider : place.name === line.label) ?? { icon: "models" };
  return { icon: line.kind === "server" ? "connections" : "skills" };
};

const MODELS_ONLY = "Attached for models";
/* What the tile says after the press, in the words the old card used. */
const word = (line: SetUpLineV1): string | undefined => {
  if (line.state === "working") return "Working";
  /* A harness the keychain kept to models only says so, and its whole line is the tile's title. */
  if (line.state === "done") return line.kind === "harness" ? line.said?.startsWith(MODELS_ONLY) ? MODELS_ONLY : "Attached" : "Added";
  if (line.state === "skipped") return line.said?.startsWith("Already") ? line.kind === "harness" ? "Attached" : "In Connect" : "Not supported";
  if (line.state === "failed") return "Failed";
  /* A found sign in that ran out says so in its own note. */
  if (line.state === "needs_person") return line.signIn?.expired ? undefined : "Needs you";
  return undefined;
};

/* What a found server, skill or plugin is and where it came from. Set up notes say "From <harness>"
   for those; any other note says more than the kind, so it stays. */
const KIND = { server: "Server", skill: "Skill", plugin: "Plugin" } as const;
const about = (line: SetUpLineV1): string | undefined => {
  if (line.kind === "model" || line.kind === "harness") return line.note;
  if (line.note && !line.note.startsWith("From ")) return line.note;
  return line.note ? `${KIND[line.kind]} from ${line.note.slice("From ".length)}` : KIND[line.kind];
};

const TICK = <span className="check-mark"><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M6 12.4 L10.2 16.6 L18 8" /></svg></span>;

function Tile({ face, name, sub, detail, mark, pressed, disabled, onClick }: {
  face: Parameters<typeof Face>[0]["item"];
  name: string;
  sub?: string;
  /** The whole line when the sub line is a short form of it. */
  detail?: string;
  mark: ReactNode;
  pressed?: boolean;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" className="tile" aria-pressed={pressed} disabled={disabled} title={detail ?? sub ? `${name}. ${detail ?? sub}` : name} onClick={onClick}>
      <Face item={face} />
      <span className="tile-mark">{mark}</span>
      <b>{name}</b>
      {sub ? <small>{sub}</small> : null}
    </button>
  );
}

/** One thing Connect found, as a toggle. A tick says it is in; after the press it turns, then settles. */
export function FoundTile({ line, on, running, onFlip }: { line: SetUpLineV1; on: boolean; running: boolean; onFlip: (on: boolean) => void }) {
  const said = word(line);
  const kept = line.state === "working" || line.state === "done" || line.state === "skipped" && line.said?.startsWith("Already") === true;
  const mark = line.state === "working" ? <span className="spin" aria-hidden="true" />
    : line.state === "failed" || line.state === "needs_person" ? ICONS.warn
      : line.state === "skipped" && !kept ? null
        : <span className="check" data-state={on || kept ? "checked" : "unchecked"} aria-hidden="true">{on || kept ? TICK : null}</span>;
  const name = line.signIn ? `${line.signIn.harness} sign in` : line.label;
  return <Tile face={faceOf(line)} name={name} sub={said ?? about(line)} detail={said === undefined ? line.detail : said === MODELS_ONLY ? line.said : undefined} mark={mark} pressed={line.state === "todo" ? on : kept} disabled={line.state !== "todo" || running} onClick={() => onFlip(!on)} />;
}

/** A popular choice on an empty Mac: it opens the add flow Connect already has for it. */
export function ChoiceTile({ face, name, sub, onClick }: { face: Parameters<typeof Face>[0]["item"]; name: string; sub?: string; onClick: () => void }) {
  return <Tile face={face} name={name} sub={sub} mark={ICONS.plus} onClick={onClick} />;
}
