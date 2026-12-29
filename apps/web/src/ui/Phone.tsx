import { useEffect, useMemo, useState, type ReactNode } from "react";
import { encode } from "uqr";

import { THIS_MAC } from "../data/platform";
import { clock, dayName } from "../data/say";
import { useHolds, type Holds, type PhoneStatus } from "../product-control/Holds";
import { onLan } from "../product-control/transport";
import { Confirm } from "./AccountSheets";
import { ICONS } from "./icons";
import { CopyName, WarnNote } from "./Note";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";
import { useOnce } from "./use-once";

/** The relay Enclavis runs. Pairing fills it in when none is set, so the person never types an address. */
const RELAY = "wss://relay.enclavis.io/relay";
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";
export const ENCLAVIS = "https://app.enclavis.io/";
/** The Enclavis web takes a pairing link after #connect-link= and drops it from the address at once. */
const ENCLAVIS_LINK = `${ENCLAVIS}#connect-link=`;
const WEB = "Enclavis web";
/** The Enclavis web links Connect marked (enclavisWebLinks in paired-device-store.ts). */
export const webLinks = (status: PhoneStatus): PhoneStatus["devices"] => status.devices.filter((device) => device.enclavis);
/** This computer is linked to Enclavis: an Enclavis web link that is not stale. */
export const linkedToEnclavis = (status: PhoneStatus): boolean => webLinks(status).some((device) => !device.stale);
export const LINK_SAY = "Opens Enclavis in your browser and links this computer.";

/** A one time pairing link. The press that asks for it is the owner's yes: it sets the relay if none is set and turns the phone remote on. A Link Enclavis press marks it as the Enclavis web link. */
const newPairing = async (holds: Holds, enclavis = false) => {
  const status = await holds.phones();
  if (!status.relayUrl) await holds.changePhone({ op: "relay", url: RELAY });
  if (!status.phone) await holds.changePhone({ op: "on" });
  return holds.changePhone(enclavis ? { op: "pair", enclavis: true } : { op: "pair" });
};

/** The phone remote and the devices still paired with it, read each time a page opens, after a change, and every 30 seconds while it shows, so when a link last reached this computer moves while it is in use. */
/* The last answer, so a page drawn again starts from it instead of from nothing. */
let lastPhones: PhoneStatus | undefined;
/** The paired devices, a reread, and whether Connect failed to say. */
export function usePhones(): [PhoneStatus | undefined, () => void, boolean] {
  const holds = useHolds();
  const [status, setStatus] = useState(lastPhones);
  const [failed, setFailed] = useState(false);
  const reread = () => { if (holds && !onLan()) void holds.phones().then((read) => { lastPhones = { ...read, devices: read.devices.filter((device) => !device.removedAt) }; setStatus(lastPhones); setFailed(false); }, () => setFailed(true)); };
  useEffect(() => { reread(); const tick = setInterval(reread, 30_000); return () => clearInterval(tick); }, [holds !== null]);
  return [status, reread, failed];
}

/** The pairing link as a QR code, drawn here with no network call. Dark on a light tile in both themes, as a camera reads it. */
function Qr({ text }: { text: string }) {
  const { path, size } = useMemo(() => {
    const { data, size } = encode(text, { ecc: "M", border: 2 });
    return { size, path: data.flatMap((row, y) => row.flatMap((dark, x) => dark ? [`M${x} ${y}h1v1h-1z`] : [])).join("") };
  }, [text]);
  return <svg className="phone-qr" viewBox={`0 0 ${size} ${size}`} shapeRendering="crispEdges" role="img" aria-label="QR code of the pairing link"><path d={path} /></svg>;
}

const left = (until: number, now: number): string => {
  const seconds = Math.max(0, Math.ceil((until - now) / 1000));
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, "0")}`;
};

/*
 * Pairing a phone in one sheet: the QR code of a one time link, how long it works, then the six digits the
 * phone shows, typed here. Opening the sheet sets the relay if none is set and turns the remote on.
 * The link itself never shows as text; Copy link is there for a phone that cannot scan.
 * For a browser that already waits, as the companion's Link to Enclavis makes, the sheet takes the six digits only.
 */
export function PairPhone({ onClose, onPaired, waiting = false }: { onClose: () => void; onPaired: () => void; waiting?: boolean }) {
  const holds = useHolds();
  const [pairing, setPairing] = useState<{ readonly link: string; readonly until: number }>();
  const [digits, setDigits] = useState("");
  const [refused, setRefused] = useState<string>();
  const [paired, setPaired] = useState(false);
  const [now, setNow] = useState(Date.now());
  const { working, once } = useOnce();
  const start = async () => {
    if (!holds) return;
    setRefused(undefined); setDigits("");
    try {
      const answer = await newPairing(holds);
      if (answer.link && answer.expiresAt) { setPairing({ link: answer.link, until: Date.parse(answer.expiresAt) }); setNow(Date.now()); }
    } catch (error) { setRefused(said(error)); }
  };
  useEffect(() => { if (!waiting) once(start); }, []);
  useEffect(() => { const tick = setInterval(() => setNow(Date.now()), 1000); return () => clearInterval(tick); }, []);
  const confirm = async () => {
    if (!holds) return;
    setRefused(undefined);
    try { await holds.changePhone({ op: "confirm", code: digits }); setPaired(true); onPaired(); }
    catch (error) { setRefused(said(error)); }
  };
  const close = () => { if (holds && (pairing || waiting) && !paired) void holds.changePhone({ op: "cancel" }).catch(() => undefined); onClose(); };
  const expired = pairing !== undefined && pairing.until <= now;
  /* A waiting browser is the Enclavis web linking this computer, not a phone. */
  const title = waiting ? `Link ${THIS_MAC} to Enclavis` : "Pair your phone";
  return (
    <Sheet label={title} onClose={close}>
      <div className="panel phone-pair">
        <div className="body-top"><h3>{paired ? waiting ? "Linked" : "Paired" : title}</h3></div>
        {paired ? (
          <>
            <p className="acct-say">{waiting ? `Enclavis is linked to ${THIS_MAC}. Chats from Enclavis can now run here.` : `Your phone now shows your sessions on ${THIS_MAC} and can answer what waits for you.`}</p>
            <div className="note-acts"><button type="button" className="cta" data-first onClick={onClose}>Done</button></div>
          </>
        ) : (
          <form onSubmit={(event) => { event.preventDefault(); once(confirm); }}>
            {waiting ? <p className="acct-say">Enclavis is open in your browser and shows six digits. Type them here to link {THIS_MAC}. If you did not start this, close this sheet.</p> : <>
              <p className="acct-say">Scan this code with your iPhone camera, then open the link in Safari.</p>
              <div className="phone-qr-seat">
                {pairing ? <Qr text={pairing.link} /> : <span className="phone-qr phone-qr-wait" aria-label="Making the code" />}
                <small className="phone-left" aria-live="polite">{pairing === undefined ? "Making the code" : expired ? "This code has expired." : `Works for ${left(pairing.until, now)}`}</small>
              </div>
            </>}
            {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
            <div className="field">
              <label htmlFor="phone-digits">{waiting ? "Type the six digits your browser shows" : "Type the six digits your phone shows"}</label>
              <input id="phone-digits" className="phone-digits" value={digits} inputMode="numeric" autoComplete="one-time-code" maxLength={6} spellCheck={false}
                onChange={(event) => { setDigits(event.target.value.replace(/\D/g, "").slice(0, 6)); setRefused(undefined); }} />
            </div>
            <div className="note-acts">
              <button type="submit" className="cta" disabled={working || digits.length !== 6 || pairing === undefined && !waiting}>{working ? "Working" : "Confirm"}</button>
              {waiting ? null : expired || pairing === undefined ? <button type="button" className="pill" disabled={working} onClick={() => once(start)}>Show a new code</button>
                : <CopyName name={pairing.link} label="Copy link" className="pill" />}
            </div>
          </form>
        )}
      </div>
    </Sheet>
  );
}

const CLOUD = "Enclavis team cloud";
/** A device's name here: the team cloud by what it is, whatever name it paired with. */
const shown = (device: PhoneStatus["devices"][number]): string => device.kind === "cloud" ? CLOUD : device.name;

/** The Phone section of Settings: the phone remote switch, Pair your phone, and each paired phone and the team cloud with Remove. */
export function PhoneSettings() {
  const holds = useHolds();
  const [status, reread] = usePhones();
  const [open, setOpen] = useState(false);
  const [asking, setAsking] = useState<"off" | "trust" | "untrust" | "unlink" | PhoneStatus["devices"][number]>();
  const [refused, setRefused] = useState<string>();
  const [webRefused, setWebRefused] = useState<string>();
  const linking = useLinkEnclavis(reread);
  if (!holds || status === undefined) return null;
  const change = async (input: Parameters<typeof holds.changePhone>[0]) => {
    try { await holds.changePhone(input); setRefused(undefined); } catch (error) { setRefused(said(error)); }
    setAsking(undefined); reread();
  };
  const listed = status.devices.filter((device) => device.kind === "phone" || device.kind === "cloud");
  const seen = (at: string) => when(Date.parse(at));
  /* The companion's own test of the link, so Settings and the companion never disagree. */
  const linked = linkedToEnclavis(status);
  const openWeb = () => { setWebRefused(undefined); void holds.openPage(ENCLAVIS).catch((error: unknown) => setWebRefused(error instanceof Error ? error.message : "Your browser did not open.")); };
  return (
    <section className="act-col">
      <h2>Phone</h2>
      <div className="list act-col">
        <div className="set wrap" data-find="set-phone">{ICONS.phone}<span id="set-phone">Phone remote<small>See your sessions and answer what waits for you from your phone.</small></span>
          <span className="act-row"><button type="button" className="btn" onClick={() => setOpen(true)}>Pair your phone</button></span>
          <span className="changed quiet"><span className="grow">{refused ?? (status.phone ? `Paired phones reach ${THIS_MAC} through the Enclavis relay.` : "Off. Paired phones stay paired for next time.")}</span>
            <Switch aria-label="Phone remote" checked={status.phone} onCheckedChange={(on) => { if (on) void change({ op: "on" }); else setAsking("off"); }} />
          </span>
          {listed.map((device) => (
            <span key={device.deviceId} className="changed quiet"><span className="grow">{shown(device)}<small>{device.kind === "cloud" ? "Syncs Brain. " : ""}Paired {seen(device.pairedAt)}.</small></span>
              <span className="act-row"><button type="button" className="btn" onClick={() => setAsking(device)}>Remove</button></span>
            </span>
          ))}
        </div>
        <div className="set wrap" data-find="set-enclavis">{ICONS.enclavis}<span>{WEB}<small>{linked ? `Linked to Enclavis. Last reached ${when(Math.max(...webLinks(status).map(lastReached)))}.` : LINK_SAY}</small></span>
          <span className="act-row">{linked ? <><button type="button" className="btn" onClick={openWeb}>Open Enclavis</button><button type="button" className="btn" onClick={() => setAsking("unlink")}>Unlink</button></>
            : <button type="button" className="btn" disabled={linking.working} onClick={linking.press}>Link Enclavis</button>}</span>
          {linking.refused ?? webRefused ? <span className="changed quiet"><span className="grow">{linking.refused ?? webRefused}</span></span> : null}
        </div>
        {status.team ? <TeamRow team={status.team} seen={seen} ask={setAsking} allow={(keyId) => void change({ op: "team", team: "allow", keyId })} /> : null}
      </div>
      {open ? <PairPhone onClose={() => { setOpen(false); reread(); }} onPaired={reread} /> : null}
      {linking.sheet}
      {asking === "unlink" ? <ConfirmUnlink status={status} onClose={() => setAsking(undefined)} onDone={(why) => { setWebRefused(why); setAsking(undefined); reread(); }} /> : null}
      {asking === "off" ? <Confirm title="Turn off the phone remote?" say="Paired phones lose the remote at once. They stay paired for next time." act="Turn off" onConfirm={() => change({ op: "off" })} onClose={() => setAsking(undefined)} /> : null}
      {typeof asking === "object" ? <Confirm title={`Remove ${shown(asking)}?`} say={asking.kind === "cloud" ? "Brain stops syncing to it at once. To sync again, pair it again from Enclavis." : "It loses the phone remote at once. To use it again, pair it again."} act="Remove" onConfirm={() => change({ op: "remove", deviceId: asking.deviceId })} onClose={() => setAsking(undefined)} /> : null}
      {asking === "trust" && status.team ? <Confirm title={`Trust ${status.team.teamName}?`} say={`Members of ${status.team.teamName} can then link their browsers to ${THIS_MAC}. Trust it only if Settings, Team in your browser shows ${status.team.fingerprint}.`} act="Trust" onConfirm={() => change({ op: "team", team: "trust" })} onClose={() => setAsking(undefined)} /> : null}
      {asking === "untrust" && status.team ? <Confirm title={`Untrust ${status.team.teamName}?`} say="Every member key this Mac took from the team loses its link at once. Phones you paired here stay paired." act="Untrust" onConfirm={() => change({ op: "team", team: "untrust" })} onClose={() => setAsking(undefined)} /> : null}
    </section>
  );
}

/** Unlink Enclavis, asked first: every Enclavis web link goes. The companion and Settings both ask it. */
export function ConfirmUnlink({ status, onClose, onDone }: { status: PhoneStatus; onClose: () => void; onDone: (refused?: string) => void }) {
  const holds = useHolds();
  const unlink = async () => {
    try { for (const device of webLinks(status)) await holds?.changePhone({ op: "remove", deviceId: device.deviceId }); onDone(); }
    catch (error) { onDone(said(error)); }
  };
  return <Confirm title="Unlink Enclavis?" say="Enclavis can no longer reach this computer. To use it again, link again." act="Unlink" onConfirm={unlink} onClose={onClose} />;
}

/** The team cloud a browser offered or this Mac trusts: its name and fingerprint, Trust or Untrust, and each member key that waits for Allow. */
function TeamRow({ team, seen, ask, allow }: { team: NonNullable<PhoneStatus["team"]>; seen: (at: string) => string; ask: (what: "trust" | "untrust") => void; allow: (keyId: string) => void }) {
  return (
    <div className="set wrap" data-find="set-team">{ICONS.who}<span id="set-team">Team {team.teamName}<small>Fingerprint {team.fingerprint}</small></span>
      <span className="act-row"><button type="button" className="btn" onClick={() => ask(team.state === "offer" ? "trust" : "untrust")}>{team.state === "offer" ? "Trust" : "Untrust"}</button></span>
      <span className="changed quiet"><span className="grow">{team.state === "offer" ? `${team.memberName} offered this team from their browser.` : team.stale ? `Team list not updated since ${seen(team.updatedAt)}.` : `Members link their browsers with keys the team signs.`}</span></span>
      {team.state === "trusted" ? team.waiting.map((key) => (
        <span key={key.keyId} className="changed quiet"><span className="grow">{key.name}<small>{key.label} waits to link.</small></span>
          <span className="act-row"><button type="button" className="btn" onClick={() => allow(key.keyId)}>Allow</button></span>
        </span>
      )) : null}
    </div>
  );
}

/** One quiet line on Home while no phone is paired. It opens the same sheet as Settings. */
export function PhoneEntry() {
  const [status, reread] = usePhones();
  const [open, setOpen] = useState(false);
  if (status === undefined || status.devices.some((device) => device.kind === "phone" && !device.enclavis) && !open) return null;
  return (
    <>
      <p className="banner quiet">{ICONS.phone}<span>Use Connect from your phone</span>
        <span className="act-row"><button type="button" className="btn sm" onClick={() => setOpen(true)}>Pair your phone</button></span>
      </p>
      {open ? <PairPhone onClose={() => { setOpen(false); reread(); }} onPaired={reread} /> : null}
    </>
  );
}

/**
 * Link Enclavis: one press makes a one time pairing link and opens the Enclavis web with it in the
 * person's browser. The web then shows six digits, and the sheet here takes them.
 */
export function useLinkEnclavis(reread: () => void): { press: () => void; working: boolean; refused?: string; sheet: ReactNode } {
  const holds = useHolds();
  const [waiting, setWaiting] = useState(false);
  const [refused, setRefused] = useState<string>();
  const { working, once } = useOnce();
  const press = () => once(async () => {
    if (!holds) return;
    setRefused(undefined);
    try {
      const { link } = await newPairing(holds, true);
      if (!link) throw new Error("Connect gave no pairing link. Try again.");
      await holds.openPage(ENCLAVIS_LINK + encodeURIComponent(link))
        .catch(async (error: unknown) => { await holds.changePhone({ op: "cancel" }).catch(() => undefined); throw error; });
      setWaiting(true);
    } catch (error) { setRefused(said(error)); }
    reread();
  });
  return { press, working, refused, sheet: waiting ? <PairPhone waiting onClose={() => { setWaiting(false); reread(); }} onPaired={reread} /> : null };
}

/** A moment as the window says it: day and time. */
export const when = (at: number): string => `${dayName(at)} at ${clock(at)}`;
/** When the Enclavis web link last reached this computer: now while it holds its link, else when its link last ended or it paired. */
export const lastReached = (device: PhoneStatus["devices"][number]): number => Math.max(Date.parse(device.pairedAt), Date.parse(device.linkedAt ?? device.pairedAt));

/**
 * One quiet line on Home and the first run until the Enclavis web is linked, and again once Connect counts
 * every Enclavis web link stale, so one press links it again. The first run sets it apart as a group of its own.
 */
export function EnclavisEntry({ group = false }: { group?: boolean }) {
  const [status, reread] = usePhones();
  const linking = useLinkEnclavis(reread);
  if (status === undefined || linkedToEnclavis(status) && !linking.sheet) return null;
  const web = webLinks(status);
  const say = web.length ? `Enclavis has not reached this computer since ${dayName(Math.max(...web.map(lastReached)))}. Link again to reconnect.` : LINK_SAY;
  const line = (
    <p className="banner quiet">{ICONS.enclavis}<span>{linking.refused ?? say}</span>
      <span className="act-row"><button type="button" className="btn sm" disabled={linking.working} onClick={linking.press}>Link Enclavis</button></span>
    </p>
  );
  return <>{group ? <section className="tiles-group act-col" aria-label="Enclavis">{line}</section> : line}{linking.sheet}</>;
}

/**
 * The companion asks here for the six digits of a waiting browser when notices are off. Each ask is a new
 * sheet, so one left open from an earlier link never hides it. The app also marks the window, so an ask
 * sent while the page still loads is seen once it mounts. While asked, no first run shows behind the
 * sheet; it comes back after Done.
 */
export function usePhoneCodeAsk(): { asked: boolean; sheet: ReactNode } {
  const [ask, setAsk] = useState(0);
  useEffect(() => {
    const mark = window as { connectPhoneCode?: boolean };
    const again = () => { mark.connectPhoneCode = false; setAsk((count) => count + 1); };
    if (mark.connectPhoneCode) again();
    window.addEventListener("connect-phone-code", again);
    return () => window.removeEventListener("connect-phone-code", again);
  }, []);
  return { asked: ask > 0, sheet: ask ? <PairPhone key={ask} waiting onClose={() => setAsk(0)} onPaired={() => undefined} /> : null };
}
