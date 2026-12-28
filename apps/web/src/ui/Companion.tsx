import { useState, type CSSProperties } from "react";

import { THIS_MAC_UP } from "../data/platform";
import { clock, dayName } from "../data/say";
import type { EnclavisAccountSnapshotV1 } from "../../../../packages/connect/src/contracts/types";
import { useHolds, type PhoneStatus } from "../product-control/Holds";
import { fact } from "./Account";
import { Confirm } from "./AccountSheets";
import { ICONS } from "./icons";
import { Mark } from "./Mark";
import { WarnNote } from "./Note";
import { ENCLAVIS, LINK_SAY, lastReached, useLinkEnclavis, webLinks } from "./Phone";

/* Without a link, Connect first offers the link, and Connect on its own as the quiet way out. Linked, Connect
   is the companion that keeps the link: Enclavis web does the rest. Both take the whole window, as the first run does. */

const when = (at: number): string => `${dayName(at)} at ${clock(at)}`;

/** The first screen of a Connect not linked to Enclavis. */
export function LinkFirst({ still, onReread, onOwn }: { still: boolean; onReread: () => void; onOwn: () => void }) {
  const linking = useLinkEnclavis(onReread);
  return (
    <div className="panel welcome" key="link-first">
      <header className="welcome-head">
        <Mark size={48} still={still} />
        <h1 tabIndex={-1}>Enclavis Connect</h1>
        <p role="status">{linking.refused ?? LINK_SAY}</p>
      </header>
      <footer className="welcome-foot">
        <button type="button" className="btn main" aria-busy={linking.working || undefined} disabled={linking.working} onClick={linking.press}>
          {linking.working ? <span className="spin" aria-hidden="true" /> : null}Link Enclavis
        </button>
        <button type="button" className="btn" onClick={onOwn}>Use Connect on its own</button>
      </footer>
      {linking.sheet}
    </div>
  );
}

/** The companion: what it is linked to, whether this computer is ready, and the four presses it needs. */
export function Linked({ status, account, problem, still, onReread, onStart, onFull }: {
  status: PhoneStatus;
  account?: EnclavisAccountSnapshotV1;
  /** What stops this computer now, in one line, or nothing when it is ready. */
  problem?: string;
  still: boolean;
  onReread: () => void;
  /** Present while Connect has stopped. */
  onStart?: () => void;
  onFull: () => void;
}) {
  const holds = useHolds();
  const [asking, setAsking] = useState(false);
  const [refused, setRefused] = useState<string>();
  const web = webLinks(status);
  const signedIn = account?.state === "ready";
  const team = status.team?.state === "trusted" ? status.team.teamName : undefined;
  const name = (signedIn ? fact(account.profile?.displayName) ?? account.displayName : undefined) ?? team ?? "Enclavis";
  const mail = signedIn ? fact(account.profile?.email) : undefined;
  const reached = when(Math.max(...web.map(lastReached)));
  const open = () => { void holds?.openPage(ENCLAVIS).catch((error: unknown) => setRefused(error instanceof Error ? error.message : "Your browser did not open.")); };
  const unlink = async () => {
    try { for (const device of web) await holds?.changePhone({ op: "remove", deviceId: device.deviceId }); setRefused(undefined); }
    catch (error) { setRefused(error instanceof Error ? error.message : "Connect did not answer. Try again."); }
    setAsking(false); onReread();
  };
  return (
    <div className="panel welcome" key="companion">
      <header className="welcome-head">
        <Mark size={48} still={still} />
        <h1 tabIndex={-1}>Enclavis Connect</h1>
      </header>
      <div className="welcome-body" style={{ "--cols": 2 } as CSSProperties}>
        <div className="list">
          <div className="set">{ICONS.enclavis}<span>Linked to {name}<small>{mail ? `${mail}. ` : ""}Last reached {reached}.</small></span></div>
          <div className="set" role="status">{problem ? ICONS.warn : ICONS.done}<span>{THIS_MAC_UP}<small>{problem ?? "Ready."}</small></span>
            {onStart ? <button type="button" className="btn sm" onClick={onStart}>Start Connect</button> : null}
          </div>
        </div>
        {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
      </div>
      <footer className="welcome-foot">
        <button type="button" className="btn main" onClick={open}>Open Enclavis</button>
        <button type="button" className="btn" onClick={() => setAsking(true)}>Unlink</button>
        <button type="button" className="btn" onClick={onFull}>Show full Connect</button>
      </footer>
      {asking ? <Confirm title="Unlink Enclavis?" say="Enclavis can no longer reach this computer. To use it again, link again." act="Unlink" onConfirm={unlink} onClose={() => setAsking(false)} /> : null}
    </div>
  );
}
