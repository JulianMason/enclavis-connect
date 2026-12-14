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

export const needsReconnect = (line: SetUpLineV1) => line.signIn?.expired || line.reason === "signed_out" || line.reason === "disconnected" ||
  line.reason === "credential_rejected" || line.reason === "keychain_denied" || line.reason === "not_offered";

const MODELS_ONLY = "Attached for models";
/* A disabled tile describes the result. The enabled action comes from FirstRun. */
const word = (line: SetUpLineV1): string | undefined => {
  if (line.state === "working") return "Working";
  if (line.need === "allow") return line.state === "todo" ? "Check access after setup" : "Waiting for access";
  if (line.state === "done" && line.said?.startsWith("Attached for tools only")) return "Attached for tools only";
  /* A harness the keychain kept to models only says so, and its whole line is the tile's title. */
  if (line.state === "done") return line.kind === "harness" ? line.said?.startsWith(MODELS_ONLY) ? MODELS_ONLY : "Attached" : "Added";
  if (line.state === "skipped") return line.said?.startsWith("Already") ? line.kind === "harness" ? "Attached" : "In Connect" : "Not supported";
  if (line.state === "failed" || line.state === "needs_person") {
    if (line.reason === "model_check_failed") return "Model check failed";
    if (line.reason === "attachment_changed") return "Review access";
    if (line.need === "window") return "Waiting for approval";
    if (line.need === "model") return "Needs a model";
    if (line.signIn?.expired) return "Sign-in expired";
    if (needsReconnect(line)) return "Disconnected";
    return line.state === "failed" ? "Setup failed" : "Setup paused";
  }
  return undefined;
};

/* What a found server, skill or plugin is and where it came from. Set up notes say "From <harness>"
   for those; any other note says more than the kind, so it stays. */
const KIND = { server: "Server", skill: "Skill", plugin: "Plugin" } as const;
const about = (line: SetUpLineV1): string | undefined => {
  if (line.kind === "harness") return line.note ?? "Installed";
  if (line.kind === "model") return line.note ?? "Model provider";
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
  const kept = line.state === "working" || line.state === "done" || line.state === "skipped" && (line.need === "allow" || line.said?.startsWith("Already") === true);
  const mark = line.state === "working" ? <span className="spin" aria-hidden="true" />
    : line.state === "failed" || line.state === "needs_person" || line.need === "allow" && kept ? ICONS.warn
      : line.state === "skipped" && !kept ? null
        : <span className="check" data-state={on || kept ? "checked" : "unchecked"} aria-hidden="true">{on || kept ? TICK : null}</span>;
  const name = line.signIn ? `${line.signIn.plan} from ${line.signIn.harness}` : line.label;
  const detail = line.need === "allow" ? said : line.state === "todo" ? line.detail : line.said;
  return <Tile face={faceOf(line)} name={name} sub={said ?? line.heldBack ?? (line.signIn?.warning || line.signIn?.keychain ? line.detail : about(line))} detail={detail ?? line.said}
    mark={mark} pressed={line.state === "todo" ? on : kept} disabled={line.state !== "todo" || running} onClick={() => onFlip(!on)} />;
}

/** A popular choice on an empty Mac: it opens the add flow Connect already has for it. */
export function ChoiceTile({ face, name, sub, onClick }: { face: Parameters<typeof Face>[0]["item"]; name: string; sub: string; onClick: () => void }) {
  return <Tile face={face} name={name} sub={sub} mark={ICONS.plus} onClick={onClick} />;
}
