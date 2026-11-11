import { HOST, hostedNow, hostWell, hostWhy, type AccountMood, type Who } from "../data/enclavis";
import type { SectionKey, World } from "../data/types";
import type { EnclavisAccountFactV1, EnclavisAccountSnapshotV1, EnclavisRoomWakeAgentV1 } from "../../../../packages/connect/src/contracts/types";
import { ICONS } from "./icons";

/* The Enclavis Account, which Connect does not need.
 *
 * This page exists to say that clearly and to keep saying it. Everything on
 * the canvas works with no account at all. Signing in adds models Enclavis
 * hosts, integrations Enclavis manages and somewhere other than this Mac to
 * run work. It unlocks nothing that was already working.
 *
 * What it adds joins the lists that already exist. There is no hosted models
 * page and no hosted connections page here, and there is nothing on this page
 * to grant a hosted resource with: that is the Agent access control on the
 * resource itself, the same one every local resource uses. */

/** The two letters a missing picture falls back to. A provider that sent no
 *  avatar is not a state, so nothing here treats it as one. */
const initials = (name: string): string =>
  name.split(" ").map((w) => w[0] ?? "").join("").slice(0, 2).toUpperCase();

/** What the last attempt did, where it did not end in an account. */
const ENDED: Partial<Record<AccountMood, { say: string; why: string }>> = {
  cancelled: {
    say: "You cancelled on the Enclavis page",
    why: "Nothing was signed in and nothing was written. Connect is exactly as you left it.",
  },
  expired: {
    say: "That sign in expired",
    why: "The page sat too long to be used. Nothing was signed in. Starting again makes a fresh one.",
  },
  "no-browser": {
    say: "Connect could not open your browser",
    why: "Connect never sees your password, so it will not ask for one here. Open the address below yourself instead.",
  },
};

const WHERE = "https://enclavis.ai/connect/sign-in";
const accountFactText = (fact: EnclavisAccountFactV1<string> | EnclavisAccountFactV1<readonly string[]>): string => {
  if (fact.status === "available") return typeof fact.value === "string" ? fact.value : fact.value.join(", ") || "None";
  return `Unavailable · ${fact.reason.replaceAll("_", " ")} (${fact.provenance.replaceAll("canonical_", "").replaceAll("_", " ")})`;
};

const WAKE_ENDED: Record<NonNullable<EnclavisRoomWakeAgentV1["lastWake"]>["status"], string> = { claiming: "starting", running: "running now", completed: "answered", failed: "did not finish", refused: "turned down", cancelled: "stopped from the room" };
const roomWakeLine = (agent: EnclavisRoomWakeAgentV1): string => {
  const now = !agent.enabled ? "Off. Rooms are told room wake is turned off" : agent.running ? "Answering a room now" : agent.online ? "On. Online in Enclavis rooms" : "On. Offline until Connect reaches Enclavis";
  const last = agent.lastWake === undefined ? "Not asked from a room yet" : `Last asked${agent.lastWake.requestedBy ? ` by ${agent.lastWake.requestedBy}` : ""} ${new Date(agent.lastWake.startedAt).toLocaleString()}, ${WAKE_ENDED[agent.lastWake.status]}`;
  return `${now} · ${last} · Works in ${agent.folder}`;
};

export function Account({ mood, who, account, note, world, onSignIn, onCancel, onSignOut, onThing, onRoomWake }: {
  mood: AccountMood;
  who: Who | null;
  account?: EnclavisAccountSnapshotV1;
  note?: string | null;
  world: World;
  /** Hand off to the system browser, or hand off again. */
  onSignIn: () => void;
  onCancel: () => void;
  /** Read what signing out costs, before anything is signed out. */
  onSignOut: () => void;
  onThing: (key: SectionKey, name: string) => void;
  /** Turn waking one agent from Enclavis rooms on or off on this Mac. */
  onRoomWake?: (agentKey: string, enabled: boolean) => void;
}) {
  const inn = mood === "in" || mood === "reauth" || mood === "hosted-down";
  const waiting = mood === "pending" || mood === "no-browser";
  const ended = ENDED[mood];
  const well = hostWell(mood);
  const held = hostedNow(world);
  const impact = account?.hostedImpact;
  const hostedModels = impact?.models ?? held.models.map((model) => ({ connectionId: "scenario", label: model.name, enabled: true, generation: 0 }));
  const hostedToolSources = impact?.toolSources ?? [];
  const hostedConnections = impact?.connections ?? held.links.map((link) => ({ connectionId: "scenario", label: link.name }));
  const hostedConnectionCount = impact?.connectionIds.length ?? held.links.length;

  return (
    <div className="panel" key="account">
      <div className="body-top">
        <h3>{inn ? "Enclavis Account" : "Sign in to Enclavis"}</h3>
        {mood === "reauth"
          ? <button className="add" onClick={onSignIn}>Sign in again</button>
          : inn
            ? <button className="add quiet" onClick={onSignOut}>Sign out</button>
            : waiting
              ? <button className="add quiet" onClick={onCancel}>Cancel</button>
              : <button className="add" onClick={onSignIn}>Sign in</button>}
      </div>

      {/* Who you are, once the account is connected. Every line came back from
          the sign in. Nothing here was typed, which is why the page may show
          it at all. */}
      {inn ? (
        <div className="acct-who">
          {who ? <><span className="acct-face" aria-hidden>{initials(who.name)}</span><span className="acct-named"><strong>{who.name}</strong><span>{who.mail}</span></span></> : account?.displayName ? <span className="acct-named"><strong>{account.displayName}</strong><span>Enclavis account</span></span> : null}
          <span className={`state${well ? "" : " warn"}`}>{well ? "Account connected" : "Needs signing in again"}</span>
        </div>
      ) : (
        <p className="thing-line under">
          <span className="state idle">{waiting ? "Waiting for your browser" : "Not signed in"}</span>
          <span className="thing-meta">Connect works without this. Nothing on this Mac needs it.</span>
        </p>
      )}

      {note ? <p className="acct-note warn">{ICONS["fresh"]}<span>{note}</span></p> : null}

      {/* What happened last time, where it was not an account. It stands above
          everything else because it is the only new fact on the page. */}
      {ended ? (
        <p className="acct-note">
          {ICONS["fresh"]}
          <span><strong>{ended.say}.</strong> {ended.why}</span>
        </p>
      ) : null}

      {/* The hosted side is not answering. Said here as well as on Home,
          because this is the page somebody comes to when they want to know
          what their account is doing. */}
      {inn && !well ? (
        <p className="acct-note warn">
          {ICONS["fresh"]}
          <span>
            <strong>{hostWhy(mood)}</strong>{" "}
            Your local models, Connections, Skills and Packages are unaffected, and Connect is
            not running hosted work anywhere else.
          </span>
        </p>
      ) : null}

      <div className="scroll">
        {waiting ? (
          <>
            <p className="acct-say">
              {mood === "no-browser"
                ? `Connect has nothing to hand off to. Open the address below in any browser, sign in there, and Connect picks it up. This window keeps working meanwhile, and everything local keeps running.`
                : `Your browser is open on the ${HOST} sign in page. Connect is waiting for it to come back. This window keeps working while it waits, and everything local keeps running.`}
            </p>
            <dl className="fields flat">
              <div>
                <dt>The address</dt>
                <dd className="num">{WHERE}</dd>
                <button className="field-act" onClick={onSignIn}>
                  {mood === "no-browser" ? "Try the browser again" : "Open browser again"}
                </button>
              </div>
              <div>
                <dt>What Connect sees</dt>
                <dd>Never your password. Enclavis hands back a pass, and Connect keeps that on this Mac</dd>
                <span></span>
              </div>
            </dl>
          </>
        ) : inn ? (
          <>
            <p className="acct-say">
              Hosted resources stand beside your own, in the lists you already have. Nothing
              local moved, nothing local changed hands, and nothing local became an {HOST}{" "}
              resource.
            </p>
            <dl className="fields flat">
              {account?.profile ? <>
                <div><dt>Profile name</dt><dd>{accountFactText(account.profile.displayName)}</dd><span></span></div>
                <div><dt>Profile email</dt><dd>{accountFactText(account.profile.email)}</dd><span></span></div>
                <div><dt>Profile avatar</dt><dd>{accountFactText(account.profile.avatarUrl)}</dd><span></span></div>
                <div><dt>Workspaces</dt><dd>{accountFactText(account.profile.workspaceIds)}</dd><span></span></div>
              </> : null}
              <div>
                <dt>Hosted models</dt>
                <dd>
                  {hostedModels.length === 1
                    ? `1 in your Models list, labelled ${HOST}`
                    : `${hostedModels.length} in your Models list, each labelled ${HOST}`}
                  {hostedModels.length > 0 ? ` · ${hostedModels.map((model) => model.label).join(", ")}` : ""}
                </dd>
                <button className="field-act" onClick={() => onThing("models", HOST)}>Open the place</button>
              </div>
              <div>
                <dt>Hosted connections</dt>
                <dd>
                  {hostedConnectionCount === 1
                    ? `1 in your Connections list, labelled ${HOST}`
                    : `${hostedConnectionCount} in your Connections list, each labelled ${HOST}`}
                  {hostedConnections.length > 0 ? ` · ${hostedConnections.map((connection) => connection.label).join(", ")}` : ""}
                </dd>
                {held.links[0]
                  ? <button className="field-act" onClick={() => onThing("connections", held.links[0]!.name)}>Open it</button>
                  : <span></span>}
              </div>
              <div>
                <dt>Hosted tools</dt>
                <dd>{hostedToolSources.length === 0 ? "None currently projected" : hostedToolSources.map((source) => source.label).join(", ")}</dd>
                <span></span>
              </div>
              <div>
                <dt>Where hosted work runs</dt>
                <dd>On {HOST} hosts. Only what an agent sends to a hosted resource leaves this Mac</dd>
                <span></span>
              </div>
              <div>
                <dt>What stays here</dt>
                <dd>Your keys, your files, your local models and every credential you added yourself</dd>
                <span></span>
              </div>
              <div>
                <dt>Who may use a hosted resource</dt>
                <dd>Whatever its own Agent access says, the same control every local resource uses</dd>
                <span></span>
              </div>
              {account?.roomWake?.agents.map((agent) => (
                <div key={agent.agentKey}>
                  <dt>Wake {agent.displayName} from Enclavis rooms</dt>
                  <dd>{roomWakeLine(agent)}</dd>
                  {onRoomWake
                    ? <button className="field-act" onClick={() => onRoomWake(agent.agentKey, !agent.enabled)}>{agent.enabled ? "Turn off" : "Turn on"}</button>
                    : <span></span>}
                </div>
              ))}
            </dl>
          </>
        ) : (
          <>
            <p className="acct-say">
              Connect works fully without an account. Your local models, agents, Skills,
              Connections and Packages are on this Mac and stay there.
            </p>
            <dl className="fields flat">
              <div>
                <dt>What signing in adds</dt>
                <dd>Models {HOST} hosts, integrations {HOST} manages, and somewhere other than this Mac to run work</dd>
                <span></span>
              </div>
              <div>
                <dt>What it does not add</dt>
                <dd>Nothing local changes. Everything working now goes on working, signed in or out</dd>
                <span></span>
              </div>
              <div>
                <dt>What leaves this Mac</dt>
                <dd>Only work you deliberately send to a hosted resource. Nothing is uploaded because you signed in</dd>
                <span></span>
              </div>
              <div>
                <dt>Your credentials and files</dt>
                <dd>Stay here. Signing in reads none of them and sends none of them anywhere</dd>
                <span></span>
              </div>
            </dl>
          </>
        )}
      </div>
    </div>
  );
}
