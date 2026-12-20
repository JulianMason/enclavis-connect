import { useEffect, useRef, useState, type CSSProperties } from "react";

import { agentFace } from "../data/agents";
import { THIS_MAC } from "../data/platform";
import type { Attend } from "../data/types";
import type { Option } from "../flows/types";
import type { SetUpLineV1 } from "../../../../packages/connect/src/contracts/set-up";
import { findNow, flip, ticked, waitingForAccess, type SetUpView } from "../product-control/setup-run";
import { ICONS } from "./icons";
import { Mark } from "./Mark";
import { EnclavisEntry } from "./Phone";
import { ModelChoices, offersReconnect } from "./SetUpChoices";
import { FoundTile, needsReconnect } from "./SetUpTile";

const access: Attend = { id: "setup:access", title: "Model access", body: "Check your Enclavis model access in Account.", level: "Waiting", act: "Open Account", to: { open: "account" } };
const install: Attend = { id: "setup:install", title: "Choose an app", body: "In Harnesses, choose Install next to the app you want to use.", level: "Waiting", act: "Open Harnesses", to: { open: "agents" } };
const review: Attend = { id: "setup:models", title: "No model is ready", body: "Check your provider and turn on a model in Models.", level: "Waiting", act: "Open Models", to: { open: "models" } };

/* Home retries a line without a destination. A destination only opens the existing page. */
const fixOf = (line: SetUpLineV1): Pick<Attend, "act" | "to"> & Partial<Pick<Attend, "title" | "body">> => {
  if (line.need === "window") return { act: "Try again" };
  if (line.need === "model") return { title: `${line.label} is waiting`, body: "Try setup again with the available model.", act: "Try again" };
  if (line.reason === "not_authorized") return { title: "Sign-in required", body: "Sign in to your Enclavis account to continue.", act: access.act, to: access.to };
  if (line.reason === "hosted_grant_required") return { title: access.title, body: access.body, act: access.act, to: access.to };
  if (line.reason === "model_check_failed") return { title: `${line.label} could not reach your models`, act: `Open ${line.label}`, to: { open: "agents", detail: line.label } };
  if (line.reason === "attachment_changed") return { title: `${line.label} changed`, act: `Review ${line.label}`, to: { open: "agents", detail: line.label } };
  if (line.reason === "tools_not_configured") return { title: `${line.label} needs a connection`, body: "Choose the service you want to use.", act: "Add a connection", to: { open: "add-connection" } };
  if (line.reason === "source_changed") return { title: `${line.label} changed`, body: "Choose Import from harnesses to review it again.", act: "Open Harnesses", to: { open: "agents" } };
  if (line.reason === "model_selection_required") return { title: `${line.label} needs a model`, body: review.body, act: review.act, to: review.to };
  if (line.reason === "conflict" && line.kind === "skill") return { act: "Open Harnesses", to: { open: "agents" } };
  if (line.reason === "conflict" || line.state === "failed" && !needsReconnect(line)) return { act: "Try again" };
  if (line.kind === "model" && needsReconnect(line)) return { title: `${line.signIn?.plan ?? line.label} is disconnected`, body: "Choose your provider to reconnect.", act: "Choose a provider", to: { open: "add-provider" } };
  if (line.kind === "model") return { act: "Choose a provider", to: { open: "add-provider" } };
  if (line.kind === "server") return needsReconnect(line) ? { act: "Open Connections", to: { open: "connections" } } : { act: "Add a connection", to: { open: "add-connection" } };
  if (line.kind === "harness") return { act: `Open ${line.label}`, to: { open: "agents", detail: line.label } };
  return line.kind === "skill" ? { act: "Open Skills", to: { open: "skills" } } : { act: "Open Packages", to: { open: "packages" } };
};

/** What the set up left for the person, as Needs you items with one button each. A found sign in
    that ran out needs the person before any press, so its line shows once the look is done. */
export const setUpWants = (view: SetUpView, hasModel: boolean): Attend[] => view.phase !== "settled" && view.phase !== "ready" ? [] : view.lines.flatMap((line): Attend[] => {
  if (line.state !== "failed" && line.state !== "needs_person") return [];
  /* With no model yet, the page itself offers the sign in and the key. */
  if (line.need === "model" && !hasModel) return [];
  const face = line.kind === "harness" ? agentFace(line.label) : { icon: line.kind === "model" ? "models" : "connections" };
  return [{
    id: `setup:${line.id}`, title: `${line.label} did not finish setup`, body: line.said ?? "Setup is incomplete.",
    level: line.state === "failed" ? "Blocked" : "Waiting",
    ...fixOf(line),
    ...face,
  }];
});

/** The first run, as the whole window: what Connect found here as tiles to tick, and one button that sets them up. */
export function FirstRun({ view, stale, allow, signedIn, hasModel, needsProvider, still, fixes, onPlace, onKey, onFix, onRefresh, onSetUp, onLeave }: {
  view: SetUpView;
  stale?: boolean;
  allow: string[];
  signedIn: boolean;
  hasModel: boolean;
  needsProvider: boolean;
  still: boolean;
  /** What the last run left, one line each. */
  fixes: Attend[];
  /** Opens the provider's sign-in or API key sheet. */
  onPlace: (option: Option) => void;
  /** Opens the provider list. */
  onKey: () => void;
  onFix: (item: Attend) => void;
  onRefresh?: () => unknown;
  onSetUp: () => void;
  onLeave: () => void;
}) {
  /* The button that opened the page is gone, so the heading takes the focus. */
  const top = useRef<HTMLHeadingElement>(null);
  const [check, setCheck] = useState<"checking" | "pending" | "failed">();
  const recheck = async () => {
    setCheck("checking");
    try { await onRefresh?.(); setCheck("pending"); }
    catch { setCheck("failed"); }
  };
  useEffect(() => { if (document.activeElement === document.body) top.current?.focus(); }, []);
  const running = view.phase === "running";
  const looking = view.phase === "idle" || view.phase === "finding";
  const settled = view.phase === "settled";
  const todo = view.lines.filter((line) => line.state === "todo");
  const picked = todo.filter((line) => ticked(line, view.flips));
  /* A hosted model can be available before Home's count catches up. Access comes after attachment. */
  const waiting = view.lines.filter(line => waitingForAccess(line) && !fixes.some(item => item.id === `setup:${line.id}`));
  const waitingNames = waiting.map((line) => line.label).join(", ");
  const allowedNames = allow.join(", ");
  useEffect(() => { setCheck(undefined); }, [waitingNames, allowedNames, signedIn, stale]);
  const account = fixes.find((item) => item.to?.open === "account") ?? (waiting.length ? access : undefined);
  const ready = !stale && !looking && !running && !view.error;
  const apps = view.lines.filter((line) => line.kind === "harness");
  const missingApp = ready && !apps.length;
  const hosted = apps.some((line) => line.need === "allow" || line.reason === "model_check_failed");
  const models = ready && !account && !hasModel && !hosted && !picked.some((line) => line.kind === "model");
  const foundModel = models && todo.some((line) => line.kind === "model");
  const browse = models && (!picked.length || picked.some((line) => line.kind === "harness"));
  const firstFix = !models && !picked.length ? fixes[0] ?? (missingApp ? install : undefined) : undefined;
  const next = ready ? account ?? (models && needsProvider && browse ? fixes.find((item) => item.to?.open === "models") ?? review : firstFix) : undefined;
  /* The provider grid already offers reconnection. Keep other failures and approvals visible. */
  const remaining = ready ? fixes.filter((item) => item !== next && item.to?.open !== "account" &&
    !(models && item.to?.open === "add-provider" && view.lines.some((line) => `setup:${line.id}` === item.id && offersReconnect(line)))) : [];
  const prompt = next === access ? check === "checking" ? "Checking model access…"
    : check === "failed" ? "Connect couldn't check access. Try again."
    : !signedIn ? `Open Account to check your sign-in for ${waitingNames}.`
    : check === "pending" ? `Still waiting for model access: ${waitingNames}.${allow.length ? ` In Account, choose Allow for ${allowedNames}.` : " Check again in a moment."}`
    : allow.length ? `In Account, choose Allow for ${allowedNames}. Finish in your browser, then return here.`
    : `Waiting for Connect to confirm model access for ${waitingNames}. You can check again or skip for now.`
    : next === install ? next.body : next && `${next.title}. ${next.body}`;
  const sub = running ? "Setting up your choices…"
    : stale ? "Connect is catching up. Check again before continuing setup."
    : looking ? `Looking at ${THIS_MAC}…`
    : view.error ?? prompt ?? (foundModel ? "Select a model source below or choose another provider."
      : models && !view.lines.length ? `No apps or models found on ${THIS_MAC}. Start with a model provider.`
      : models && apps.length === 1 && picked.includes(apps[0]!) ? `Choose a model provider for ${apps[0]!.label}.`
      : models && picked.some((line) => line.kind === "harness") ? "Choose a model provider for your selected apps."
      : models ? "Choose a provider to add a model."
      : remaining.length ? "Finish the steps below."
      : todo.length && !picked.length ? "Select an item to set up, or skip for now."
      : picked.some((line) => line.need === "allow") ? "After setup, check Account for model access."
      : settled && !todo.length && view.lines.some((line) => line.state === "done") ? "Your choices are set up."
      : settled && !todo.length ? "There’s nothing else to set up."
      : "Select the items you want Connect to set up.");
  const helper = ready && !next && todo.length ? `${picked.length} of ${todo.length} selected` : null;
  const ink = running ? { label: "Setting up…" }
    : stale ? { label: check === "checking" ? "Checking…" : "Check again", act: check === "checking" || !onRefresh ? undefined : recheck }
    : looking ? { label: "Looking…" }
    : view.error ? { label: "Look again", act: () => void findNow() }
    : next ? { label: next.act, act: () => onFix(next) }
    : browse ? { label: "Browse all providers", act: onKey }
    : picked.length === 1 && picked[0]?.kind === "harness" ? { label: `Set up ${picked[0].label}`, act: onSetUp }
    : picked.length ? { label: picked.length < todo.length ? `Set up ${picked.length}` : picked.length > 1 ? "Set up all" : "Set up", act: onSetUp }
    : settled ? { label: "Open Home", act: onLeave }
    : todo.length ? { label: "Set up" }
    : { label: "Look again", act: () => void findNow() };
  /* Every group shares one set of tracks, so their edges line up. Found tiles alone take the
     count that leaves the last row least empty. */
  const found = view.lines.length;
  const cols = models || remaining.length || missingApp ? 4 : found <= 4 ? Math.max(found, 1) : found % 4 === 0 || found % 4 === 3 ? 4 : 3;
  return (
    <div className="panel welcome" key="welcome">
      <header className="welcome-head">
        <Mark size={48} still={still} />
        <h1 ref={top} tabIndex={-1}>Set up Enclavis Connect</h1>
        <p id="set-up-said" role="status">{sub}</p>
        {helper ? <p className="welcome-helper" role="status">{helper}</p> : null}
      </header>
      <div className="welcome-body" style={{ "--cols": cols } as CSSProperties}>
        {view.lines.length ? (
          <section className="tiles-group" aria-labelledby="setup-found">
            <h2 id="setup-found">Found on {THIS_MAC}</h2>
            <div className="tiles">
              {view.lines.map((line) => <FoundTile key={line.id} line={line} on={ticked(line, view.flips)} running={!ready} onFlip={(on) => flip(line.id, on)} />)}
            </div>
          </section>
        ) : null}
        {missingApp ? <section className="tiles-group" aria-label="Apps">
          <p className="banner quiet"><span>{next === install ? "Already installed an app?" : "Find an app in Harnesses, or check again if you just installed one."}</span>
            <span className="act-row">
              {next !== install ? <button type="button" className="btn sm" onClick={() => onFix(install)}>{install.act}</button> : null}
              <button type="button" className="btn sm" onClick={() => void findNow()}>Look again</button>
            </span>
          </p>
        </section> : null}
        {models ? <ModelChoices lines={view.lines} onPlace={onPlace} onKey={browse && !next ? undefined : onKey} /> : null}
        {remaining.length ? (
          <ul className="fixes">{remaining.map((item) => (
            <li key={item.id} className="banner">{ICONS.warn}<span><b>{item.title}.</b> {item.body}</span>
              <button type="button" className="btn sm" onClick={() => onFix(item)}>{item.act}</button>
            </li>
          ))}</ul>
        ) : null}
        <EnclavisEntry group />
      </div>
      <footer className="welcome-foot">
        <button type="button" className="btn main" aria-disabled={!ink.act || undefined} aria-busy={running || (stale ? check === "checking" : looking) || undefined} aria-describedby="set-up-said" onClick={ink.act}>
          {running ? <span className="spin" aria-hidden="true" /> : null}{ink.label}
        </button>
        {ready && waiting.length > 0 && onRefresh ? <button type="button" className="btn" aria-busy={check === "checking"} disabled={check === "checking"} onClick={() => void recheck()}>Check access again</button> : null}
        {ink.act === onLeave ? null : <button type="button" className="btn" onClick={onLeave}>Skip for now</button>}
      </footer>
    </div>
  );
}
