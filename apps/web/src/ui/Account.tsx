import { useRef, useState } from "react";
import { HOST, hostedNow, hostWell, hostWhy, type AccountMood, type Who } from "../data/enclavis";
import type { SectionKey, World } from "../data/types";
import type { EnclavisAccountFactV1, EnclavisAccountSnapshotV1, EnclavisRoomWakeAgentV1 } from "../../../../packages/connect/src/contracts/types";
import { chooseFolder, onDesktop, revealFolder, useLiveAccount, type RoomWakeChange, type RoomWakeCommit } from "./account-live";
import { ChangesSheet, Confirm, FolderSheet } from "./AccountSheets";
import { CopyName } from "./Note";
import { AgentLevels, Landings } from "./RoomWakeLevels";
import { AgentRows, FolderRows, lastPart, plural, ProposalCards, type RoomWakeLink, type RoomWakeProposal } from "./RoomWakeRows";
import { ICONS } from "./icons";
import { hostedStopSays, refusalSays } from "../product-control/plain";
import { useHolds } from "../product-control/Holds";
import { THIS_MAC } from "../data/platform";

/* The Enclavis Account, which Connect does not need. Everything on the canvas
 * works with no account at all. Signing in adds models Enclavis hosts,
 * connections Enclavis manages, and lets your agents answer teammates in
 * Enclavis rooms, working on Project folders you link on this Mac. */

const ENDED: Partial<Record<AccountMood, { say: string; why: string }>> = {
  cancelled: { say: "You cancelled the sign in", why: "Nothing was signed in and nothing was written." },
  expired: { say: "That sign in expired", why: "Nothing was signed in. Starting again makes a fresh one." },
  "no-browser": { say: "Connect could not open your browser", why: "Connect never asks for your password here. Try again below." },
};
const QUIET = new Set([undefined, "ready", "idle"]);
const CONNECTING = new Set<string | undefined>(["connecting", "handshaking", "replaying", "reconnecting", "refreshing_auth"]);
const ADDS = [
  { icon: "models", say: `Models ${HOST} hosts join your Models list.` },
  { icon: "agents", say: "Your harnesses can answer teammates in Enclavis rooms." },
  { icon: "connections", say: `Connections ${HOST} manages join your Connections list.` },
] as const;

export const fact = (value?: EnclavisAccountFactV1<string>): string | undefined => value?.status === "available" && value.value ? value.value : undefined;
const failed = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not say what happened. This page shows what is true now.";

/** The account's state in one word, from the sign in and the line to Enclavis. */
const stateOf = (mood: AccountMood, channel?: string): { word: string; tone: string } =>
  mood === "reauth" ? { word: "Expired", tone: " warn" }
    : mood === "hosted-down" ? { word: "Unreachable", tone: " warn" }
      : QUIET.has(channel) ? { word: "Connected", tone: "" }
        : channel === "reconnecting" ? { word: "Reconnecting", tone: " idle" }
        : CONNECTING.has(channel) ? { word: "Connecting", tone: " idle" } : { word: "Offline", tone: " warn" };

type Open =
  | { readonly kind: "folder"; readonly projectId?: string }
  | { readonly kind: "review"; readonly proposalId: string }
  | { readonly kind: "discard"; readonly proposalId: string; readonly fromReview: boolean };
/** A word from the window about the last account action; only a failure is a warning. */
export type AccountNote = { readonly text: string; readonly warn: boolean };
/** `copy` is an exact name the owner may need in their own tools, offered to copy rather than read. */
type Said = { readonly where: "refusal" | "agents" | "folders" | "waiting"; readonly text: string; readonly warn?: boolean; readonly copy?: string };

export function Account({ mood, who, account: given, note, world, linkedRun, onSignIn, onCancel, onSignOut, onThing, onRoomWake, onRefresh }: {
  mood: AccountMood;
  who: Who | null;
  account?: EnclavisAccountSnapshotV1;
  note?: AccountNote | null;
  world: World;
  /** The run a link to this Mac named, shown even when it is older than the rows shown. */
  linkedRun?: string;
  onSignIn: () => void;
  onCancel: () => void;
  onSignOut: () => void;
  onThing: (key: SectionKey, name: string) => void;
  /** Present when the daemon is behind the page, so this screen can read and change the account itself. */
  onRoomWake?: RoomWakeCommit;
  /** Asks the daemon for everything again, which asks Enclavis again. */
  onRefresh?: () => Promise<void>;
}) {
  const { account, lost, change, retry, allow } = useLiveAccount(given, onRoomWake);
  const [open, setOpen] = useState<Open | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [said, setSaid] = useState<Said | null>(null);
  const [refused, setRefused] = useState<string | null>(null);
  const [listing, setListing] = useState(false);
  const [retrying, setRetrying] = useState(false);
  const [allowing, setAllowing] = useState(false);
  const holds = useHolds();
  const opener = useRef<HTMLElement | null>(null);
  const top = useRef<HTMLHeadingElement>(null);
  const [publishError, setPublishError] = useState("");
  const [abandon, setAbandon] = useState<string>();
  const [reviewing, setReviewing] = useState<NonNullable<EnclavisAccountSnapshotV1["roomWake"]>["publication"]>();
  const desktop = onDesktop();

  const inn = mood === "in" || mood === "reauth" || mood === "hosted-down";
  const waiting = mood === "pending" || mood === "no-browser";
  const ended = ENDED[mood];
  const well = hostWell(mood);
  const held = hostedNow(world);
  const impact = account?.hostedImpact;
  const models = impact?.models.length ?? held.models.length;
  const connections = impact?.connectionIds.length ?? held.links.length;
  const tools = impact?.toolSources ?? [];
  const name = who?.name ?? fact(account?.profile?.displayName) ?? account?.displayName ?? "Your Enclavis account";
  const mail = who?.mail ?? fact(account?.profile?.email);
  const state = stateOf(mood, account?.channel?.state);
  const shown = account?.roomWake;
  const roomWake = shown && holds ? { ...shown, links: shown.links.filter((item) => !holds.held(item.projectId)) } : shown;
  const ready = QUIET.has(account?.channel?.state);
  const known = new Set(roomWake?.projects.map((project) => project.projectId));
  const hiddenId = (projectId: string, title: string) => !title || (account?.channel?.state === "ready" && !known.has(projectId));
  const agentName = (agentKey: string) => roomWake?.agents.find((agent) => agent.agentKey === agentKey)?.displayName;
  const proposal = open?.kind === "review" || open?.kind === "discard" ? roomWake?.proposals.find((item) => item.proposalId === open.proposalId) : undefined;
  const live = onRoomWake !== undefined;

  const show = (next: Open, from?: HTMLElement | null) => { if (from) opener.current = from; setRefused(null); setOpen(next); };
  const shut = () => {
    setOpen(null);
    requestAnimationFrame(() => { const back = opener.current; (back?.isConnected ? back : top.current)?.focus(); });
  };
  const run = async (key: string, input: RoomWakeChange): Promise<EnclavisAccountSnapshotV1 | string> => {
    setBusy(key);
    try { return await change(input); } catch (error) { return failed(error); } finally { setBusy(null); }
  };

  const toggle = async (agent: EnclavisRoomWakeAgentV1) => {
    setSaid(null);
    const result = await run(`${agent.agentKey}:enabled`, { agentKey: agent.agentKey, enabled: !agent.enabled });
    if (typeof result === "string") setSaid({ where: "agents", text: result, warn: true });
  };
  const openFolders = async (from: HTMLElement, projectId?: string) => {
    show({ kind: "folder", ...(projectId ? { projectId } : {}) }, from);
    setListing(true);
    await change({ projects: "refresh" }).catch(() => undefined);
    setListing(false);
  };
  const link = async (project: { projectId: string; name: string }, folder: string): Promise<string | undefined> => {
    const result = await run("link", { projectId: project.projectId, folder });
    if (typeof result === "string") return result;
    const linked = result.roomWake?.links.find((item) => item.projectId === project.projectId)?.folder ?? folder;
    setSaid({ where: "folders", text: `Linked ${project.name} to ${lastPart(linked)} on ${THIS_MAC}.` });
    shut();
    return undefined;
  };
  const remove = async (item: RoomWakeLink) => {
    setSaid(null);
    const refusal = holds
      ? await holds.remove({ kind: "folder", itemId: item.projectId, label: item.name, input: { projectId: item.projectId, folder: null } })
      : await run(`remove:${item.projectId}`, { projectId: item.projectId, folder: null }).then((result) => typeof result === "string" ? result : undefined);
    if (refusal !== undefined) setSaid({ where: "folders", text: refusal, warn: true });
  };
  const reveal = (item: RoomWakeLink) => void revealFolder(item.projectId).catch((error: unknown) => setSaid({ where: "folders", text: failed(error), warn: true }));
  const decide = async (item: RoomWakeProposal, accept: boolean) => {
    setSaid(null); setRefused(null);
    const result = await run(item.proposalId, { proposalId: item.proposalId, decision: accept ? "accept" : "discard" });
    if (typeof result === "string") {
      if (open?.kind === "review") setRefused(result); else { shut(); setSaid({ where: "waiting", text: result, warn: true }); }
      return;
    }
    if (open !== null) shut();
    setSaid(accept
      ? { where: "waiting", text: `Added the change to ${item.projectName} as a new branch. Nothing was merged.`, copy: item.branch }
      : { where: "waiting", text: `Discarded the change ${item.requestedBy || "a teammate"} proposed to ${item.projectName}.` });
  };

  const refusal = account?.state === "ready" ? account.channel?.refusal : undefined;
  const refusedNames = [...new Set(world.agents.marks.filter((mark) => refusal?.attachmentIds.includes(mark.agentControl?.attachmentId ?? "")).map((mark) => mark.name))];
  const refusalSaid = refusal ? refusalSays(refusal.code, refusedNames) : undefined;
  const stopSaid = account?.state === "ready" && account.hostedStop ? hostedStopSays(account.hostedStop) : undefined;
  const allowNow = async () => {
    setAllowing(true); setSaid(null);
    try { if (await allow()) setSaid({ where: "refusal", text: "Your browser is open on Enclavis. Allow it there and this clears on its own." }); }
    catch (error) { setSaid({ where: "refusal", text: failed(error), warn: true }); } finally { setAllowing(false); }
  };
  const tryAgain = async () => {
    setRetrying(true); setSaid(null);
    try { await retry(); } catch (error) { setSaid({ where: "agents", text: failed(error), warn: true }); } finally { setRetrying(false); }
  };

  const askAgain = async (refresh: () => Promise<void>) => { setRetrying(true); try { await refresh(); } finally { setRetrying(false); } };

  const noteAt = (where: Said["where"]) => said?.where === where
    ? <p className={`acct-note${said.warn ? " warn" : ""}`} role={said.warn ? "alert" : "status"}>{ICONS[said.warn ? "warn" : "done"]}<span>{said.text}</span>
        {said.copy ? <CopyName key={said.copy} name={said.copy} /> : null}
      </p>
    : null;

  return (
    <div className="panel acct" key="account">
      <div className="body-top">
        <h3 ref={top} tabIndex={-1}>{inn ? "Enclavis Account" : waiting ? "Signing in to Enclavis" : "Sign in to Enclavis"}</h3>
        {mood === "reauth" ? <button className="add" onClick={onSignIn}>Sign in again</button>
          : inn ? <button className="add quiet" onClick={onSignOut}>Sign out</button>
            : waiting ? <button className="add quiet" onClick={onCancel}>Cancel</button> : null}
      </div>

      {inn ? (
        <div className="acct-who">
          <span className="acct-face" aria-hidden>{ICONS["who"]}</span>
          <span className="acct-named"><strong>{name}</strong>{mail ? <span>{mail}</span> : null}</span>
          <span className={`state${state.tone}`}>{state.word}</span>
        </div>
      ) : (
        <div className="acct-who">
          <span className="acct-named"><span>Connect works fully without an account.</span></span>
          <span className={`state${waiting ? " idle" : " off"}`}>{waiting ? "Waiting" : "Signed out"}</span>
        </div>
      )}

      {note ? <p className={`acct-note${note.warn ? " warn" : ""}`} role="status">{ICONS[note.warn ? "warn" : "info"]}<span>{note.text}</span></p> : null}
      {ended ? <p className="acct-note">{ICONS["info"]}<span><strong>{ended.say}.</strong> {ended.why}</span></p> : null}
      {inn && !well ? (
        <p className="acct-note warn">{ICONS["warn"]}<span><strong>{hostWhy(mood)}</strong> Everything on {THIS_MAC} keeps working.</span>
          {mood === "hosted-down" && onRefresh ? <button type="button" className="field-act" disabled={retrying} onClick={() => void askAgain(onRefresh)}>{retrying ? "Trying" : "Try again"}</button> : null}
        </p>
      ) : null}
      {inn && refusalSaid ? (
        <p className="acct-note warn" role="status">{ICONS["warn"]}<span><strong>{refusalSaid.title}.</strong> {refusalSaid.body}</span>
          {live ? <span className="note-fix">
            {refusal?.code === "hosted_grant_required" ? <button type="button" className="field-act" disabled={allowing} onClick={() => void allowNow()}>{allowing ? "Allowing" : "Allow"}</button> : null}
            <button type="button" className="field-act" disabled={retrying} onClick={() => void tryAgain()}>{retrying ? "Trying" : "Try again"}</button>
          </span> : null}
        </p>
      ) : null}
      {inn && refusalSaid ? noteAt("refusal") : null}
      {inn && stopSaid ? <p className="acct-note warn" role="status">{ICONS["warn"]}<span><strong>{stopSaid.title}.</strong> {stopSaid.body}</span></p> : null}
      {inn && lost ? <p className="acct-note warn" role="alert">{ICONS["warn"]}<span>Connect is not answering. What you see may be out of date.</span></p> : null}

      <div className="scroll">
        {waiting ? (
          <>
            <p className="acct-say">
              {mood === "no-browser"
                ? `Once your browser opens the ${HOST} sign in page, sign in there and Connect picks it up. Everything on ${THIS_MAC} keeps working.`
                : `Your browser is open on the ${HOST} sign in page. Connect picks it up when you finish there, and everything on ${THIS_MAC} keeps working.`}
            </p>
            <dl className="fields flat">
              <div>
                <dt>Sign in page</dt>
                <dd>{mood === "no-browser" ? "Not open yet" : "Open in your browser"}</dd>
                <button className="field-act" onClick={onSignIn}>{mood === "no-browser" ? "Retry browser" : "Open browser again"}</button>
              </div>
            </dl>
          </>
        ) : inn ? (
          <>
            {roomWake && (roomWake.proposals.length > 0 || said?.where === "waiting") ? <>
              <h4 className="a-head">Waiting for you</h4>
              {noteAt("waiting")}
              {roomWake.proposals.length > 0 ? <p className="acct-say">Accept adds the change to your folder as a new branch. Nothing is merged or pushed.</p> : null}
              <ProposalCards
                proposals={roomWake.proposals} agentName={agentName} busy={busy}
                hidden={(item) => hiddenId(item.projectId, item.projectName)}
                onReview={(item, from) => show({ kind: "review", proposalId: item.proposalId }, from)}
                onAccept={live ? (item) => void decide(item, true) : undefined}
                onDiscard={live ? (item, from) => show({ kind: "discard", proposalId: item.proposalId, fromReview: false }, from) : undefined}
              />
            </> : null}
            {roomWake ? <Landings landings={roomWake.landings} linked={linkedRun} agentName={agentName} busy={busy} hidden={(item) => hiddenId(item.projectId, item.projectName)} run={live ? run : undefined} /> : null}
            {live && roomWake?.interruptedProposals?.map(({ proposalId, projectId, branch, resultCommit }) => {
              const link = roomWake.links.find(item => item.projectId === projectId);
              if (!link || hiddenId(projectId, link.name)) return null;
              return <section key={proposalId}>
                <h3>{link.name}: proposal outcome unknown</h3>
                <p>Check the room for {branch} at {resultCommit}. Discard removes the private copy on this Mac only.</p>
                {abandon === proposalId ? <>
                  <button type="button" disabled={!!busy} onClick={async () => {
                    setAbandon(undefined);
                    const result = await run(proposalId, { abandonProposal: proposalId, resultCommit });
                    setPublishError(typeof result === "string" ? result : "");
                  }}>Discard private copy</button>
                  <button type="button" onClick={() => setAbandon(undefined)}>Cancel</button>
                </> : <button type="button" onClick={() => setAbandon(proposalId)}>Review interrupted proposal</button>}
              </section>;
            })}
            {live && roomWake?.interruptedLandings?.map(({ landingId, projectId, branch, resultCommit, localProof }) => {
              const link = roomWake.links.find(item => item.projectId === projectId);
              if (!link || hiddenId(projectId, link.name)) return null;
              return <section key={landingId}>
                <h3>{link.name}: outcome unknown</h3>
                <p>Check the room and the local branch {branch} at {resultCommit}. {localProof ? `Last local observation: ${localProof}.` : "Connect could not confirm the local change."}</p>
                {abandon === landingId ? <>
                  <p>This clears the room continuation. It does not undo, accept or repeat the change.</p>
                  <button type="button" disabled={!!busy} onClick={async () => {
                    setAbandon(undefined);
                    const result = await run(landingId, { abandonLanding: landingId, resultCommit });
                    setPublishError(typeof result === "string" ? result : "");
                  }}>I checked the room and branch. Clear continuation</button>
                  <button type="button" onClick={() => setAbandon(undefined)}>Cancel</button>
                </> : <button type="button" onClick={() => setAbandon(landingId)}>Review interrupted change</button>}
              </section>;
            })}
            {live && roomWake?.deliveries?.map(({ projectId, branch, resultCommit, destination, verifiedAt }) => {
              const link = roomWake.links.find(item => item.projectId === projectId);
              if (!link || hiddenId(projectId, link.name)) return null;
              const view = reviewing?.projectId === projectId && reviewing.branch === branch && reviewing.resultCommit === resultCommit ? reviewing : undefined;
              const submit = async (review?: string) => {
                setPublishError(""); setReviewing(undefined);
                const result = await run(branch, review ? { publish: branch, review } : { publish: branch });
                if (typeof result === "string") setPublishError(result);
                else if (review) {
                  const receipt = result.roomWake?.publication;
                  if (!view || receipt?.review !== review || !receipt.verifiedAt || receipt.projectId !== projectId || receipt.branch !== branch || receipt.resultCommit !== resultCommit || receipt.destination !== view.destination) setPublishError("Publication could not be verified. Review the branch again.");
                } else {
                  const next = result.roomWake?.publication;
                  if (next?.projectId === projectId && next.branch === branch && next.resultCommit === resultCommit) setReviewing(next);
                  else setPublishError("This review changed. Review the branch again.");
                }
              };
              return <section key={`${projectId}:${branch}`}>
                <h3>{link.name} · {branch}</h3>
                <p className="acct-say">{resultCommit}</p>
                {verifiedAt && <p role="status">Verified at {verifiedAt} in {destination}. Undo only affects your local copy.</p>}
                {destination && !verifiedAt && <p role="status">Publication outcome unknown. Only verification is available.</p>}
                {view ? <>
                  <p>Origin: <bdi>{view.destination}</bdi> · {view.ref}</p>
                  <p>From {view.base} to {view.resultCommit}</p>
                  <pre dir="ltr">{view.history}</pre>
                  {view.review ? <button type="button" disabled={!!busy} onClick={() => void submit(view.review)}>{view.present ? "Verify existing branch" : "Confirm and publish this branch"}</button>
                    : <p>GitHub is review only. No network access.</p>}
                  <button type="button" onClick={() => setReviewing(undefined)}>Close review</button>
                </> : <button type="button" disabled={!!busy} onClick={() => void submit()}>Review publication</button>}
              </section>;
            })}
            {publishError && <p role="alert">{publishError}</p>}

            <h4 className="a-head">Room harnesses</h4>
            {roomWake && !ready ? <p className="acct-note warn">{ICONS["offline"]}<span>Rooms cannot reach {THIS_MAC} right now. Your harnesses answer again once Connect reconnects.</span></p> : null}
            {noteAt("agents")}
            {roomWake?.deviceName ? <p className="acct-say">Teammates see {THIS_MAC} as {roomWake.deviceName}.</p> : null}
            {roomWake === undefined ? (
              <p className="acct-say" role="status">{live ? "Loading your harnesses." : "Your harnesses appear here once Connect is running."}</p>
            ) : roomWake.agents.length === 0 ? (
              <p className="acct-say">No harness on {THIS_MAC} can answer in rooms yet. Harnesses you add to Connect appear here.</p>
            ) : (
              <AgentRows agents={roomWake.agents} busy={busy} onToggle={live ? (agent) => void toggle(agent) : undefined}
                levels={(agent) => <AgentLevels agent={agent} teammates={roomWake.teammates} busy={busy} run={live ? run : undefined} />} />
            )}

            {roomWake ? <>
              <h4 className="a-head">Project folders</h4>
              <p className="acct-say">Harnesses work on a separate copy and run as you on {THIS_MAC}. Nothing is pushed.</p>
              {noteAt("folders")}
              {roomWake.links.length === 0
                ? <p className="acct-say">No Project folders yet. Link one so your harnesses can work on it when someone asks.</p>
                : <FolderRows
                    links={roomWake.links} desktop={desktop} hidden={(item) => hiddenId(item.projectId, item.name)} onReveal={reveal}
                    onChange={live ? (item, from) => void openFolders(from, item.projectId) : undefined}
                    onRemove={live ? (item) => void remove(item) : undefined}
                  />}
              {live ? <button type="button" className="add acct-more" onClick={(event) => void openFolders(event.currentTarget)}>Add Project folder</button> : null}
            </> : null}

            <h4 className="a-head">Enclavis on {THIS_MAC}</h4>
            <dl className="fields flat">
              {models > 0 ? <div><dt>Models</dt><dd>{plural(models, `${HOST} model`)} in your Models list</dd><button className="field-act" onClick={() => onThing("models", "")}>Open Models</button></div> : null}
              {connections > 0 ? <div><dt>Connections</dt><dd>{plural(connections, `${HOST} connection`)} in your Connections list</dd><button className="field-act" onClick={() => onThing("connections", "")}>Open Connections</button></div> : null}
              {tools.length > 0 ? <div><dt>Tools</dt><dd>{tools.map((source) => source.label).join(", ")}</dd><span></span></div> : null}
            </dl>
            <p className="acct-say acct-stays">Your keys, files, local models and credentials stay on {THIS_MAC}.</p>
          </>
        ) : (
          <>
            <ul className="acct-adds">
              {ADDS.map((item) => <li key={item.icon}>{ICONS[item.icon]}<span>{item.say}</span></li>)}
            </ul>
            <button type="button" className="cta" onClick={onSignIn}>Sign in</button>
          </>
        )}
      </div>

      {open?.kind === "folder" && roomWake ? (
        <FolderSheet
          projects={roomWake.projects} links={roomWake.links} loading={listing} desktop={desktop}
          start={open.projectId ? [...roomWake.projects, ...roomWake.links].find((item) => item.projectId === open.projectId) : undefined}
          onPick={chooseFolder} onLink={link} onClose={shut}
        />
      ) : null}
      {open?.kind === "review" && proposal ? (
        <ChangesSheet
          proposal={proposal} agent={agentName(proposal.agentKey) ?? "your harness"} project={proposal.projectName} busy={busy === proposal.proposalId} refused={refused}
          onAccept={live ? () => void decide(proposal, true) : undefined}
          onDiscard={live ? () => setOpen({ kind: "discard", proposalId: proposal.proposalId, fromReview: true }) : undefined}
          onClose={shut}
        />
      ) : null}
      {open?.kind === "discard" && proposal ? (
        <Confirm
          title="Discard this change?"
          say={`The change ${proposal.requestedBy || "a teammate"} proposed to ${proposal.projectName} is deleted from ${THIS_MAC}. Your folder is not touched.`}
          act="Discard" onConfirm={() => decide(proposal, false)}
          onClose={open.fromReview ? () => setOpen({ kind: "review", proposalId: proposal.proposalId }) : shut}
        />
      ) : null}
    </div>
  );
}
