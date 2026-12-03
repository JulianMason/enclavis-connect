import { useEffect, useState } from "react";
import { toast } from "sonner";

import type { BuiltToolsReadV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { CommunityPackageV1, CommunityReportReasonV1 } from "../../../../packages/connect/src/contracts/hosted-types";
import { toolWords } from "../../../../packages/connect/src/contracts/operation-label";
import type { BuiltToolControl } from "./BuiltTools";
import { WarnNote } from "./Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { said } from "./ToolParts";

/* Enclavis lists every shared version, newest first. Each tool shows once per author, at its highest version; paging still counts every version. */
const latest = (rows: readonly CommunityPackageV1[]): CommunityPackageV1[] => [...rows.reduce((kept, pkg) => {
  const key = `${pkg.publisherName}\n${pkg.name}`;
  if ((kept.get(key)?.version ?? 0) < pkg.version) kept.set(key, pkg);
  return kept;
}, new Map<string, CommunityPackageV1>()).values()];

const REASONS: Readonly<Record<CommunityReportReasonV1, string>> = { malware: "It does harm", secret: "It holds a secret", broken: "It does not work", spam: "It is spam", other: "Something else" };

/* Tools people share through Enclavis. Anyone can look and install. Installing checks the package against its listed fingerprint and brings it in as a proposal that waits for you. */
export function Community({ harnesses, control, onDone, onClose }: { harnesses: BuiltToolsReadV1["harnesses"]; control: BuiltToolControl; onDone: (name: string) => void; onClose: () => void }) {
  const [typed, setTyped] = useState("");
  const [q, setQ] = useState("");
  const [found, setFound] = useState<readonly CommunityPackageV1[] | null>(null);
  const [next, setNext] = useState<number | null>(null);
  const [signedIn, setSignedIn] = useState(false);
  const [lost, setLost] = useState<string | null>(null);
  const [tick, setTick] = useState(0);
  const [picked, setPicked] = useState<{ readonly pkg: CommunityPackageV1; readonly act: "install" | "report" } | null>(null);
  const [agentId, setAgentId] = useState(harnesses[0]?.agentId ?? "");
  const [reason, setReason] = useState<CommunityReportReasonV1>("broken");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string | null>(null);

  const page = async (offset: number) => {
    try {
      const read = await control.community(q, offset);
      setFound((before) => offset === 0 ? read.packages : [...(before ?? []), ...read.packages]);
      setNext(read.nextOffset);
      setSignedIn(read.signedIn);
      setLost(null);
    } catch (error) { setLost(said(error)); }
  };
  useEffect(() => { void page(0); }, [q, tick]);

  const act = async (work: () => Promise<void>) => {
    setBusy(true);
    setRefused(null);
    try { await work(); }
    catch (error) { setRefused(said(error)); }
    finally { setBusy(false); }
  };
  const install = (pkg: CommunityPackageV1) => act(async () => {
    const added = await control.changeCommunity({ op: "install", id: pkg.id, sha256: pkg.sha256, agentId, publisherName: pkg.publisherName });
    toast(`${toolWords(added.name ?? pkg.name)} waits for you to make it live.`);
    onDone(added.name ?? pkg.name);
  });
  const report = (pkg: CommunityPackageV1) => act(async () => {
    await control.changeCommunity({ op: "report", id: pkg.id, reason, ...(note.trim() ? { note: note.trim() } : {}) });
    toast("Thank you. Enclavis will look at it.");
    setPicked(null);
    setNote("");
  });
  const remove = (pkg: CommunityPackageV1) => act(async () => {
    await control.changeCommunity({ op: "unpublish", id: pkg.id });
    toast(`${toolWords(pkg.name)} version ${pkg.version} is no longer shared.`);
    setTick((value) => value + 1);
  });

  const form = picked === null ? null : picked.act === "install" ? (
    <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void install(picked.pkg); }}>
      <div className="sched-line">
        <span className="k-said">Runs as</span>
        {harnesses.length === 0 ? <span className="k-said">Attach a harness first.</span> : (
          <Select value={agentId} onValueChange={setAgentId}>
            <SelectTrigger aria-label="Runs as"><SelectValue /></SelectTrigger>
            <SelectContent>{harnesses.map((harness) => <SelectItem key={harness.agentId} value={harness.agentId}>{harness.label}</SelectItem>)}</SelectContent>
          </Select>
        )}
      </div>
      <p className="k-said">Connect checks the package against its fingerprint, then checks the tool as it checks any proposal. It cannot reach any address until you connect what it needs, and it waits for you to make it live.</p>
      <div className="note-acts">
        <button type="submit" className="cta" disabled={busy || agentId === ""}>{busy ? "Working" : `Install ${toolWords(picked.pkg.name)}`}</button>
        <button type="button" className="pill" disabled={busy} onClick={() => setPicked(null)}>Cancel</button>
      </div>
    </form>
  ) : !signedIn ? (
    <WarnNote role="status">Sign in to Enclavis in Settings to report a tool.</WarnNote>
  ) : (
    <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void report(picked.pkg); }}>
      <div className="sched-line">
        <span className="k-said">Why</span>
        <Select value={reason} onValueChange={(value) => setReason(value as CommunityReportReasonV1)}>
          <SelectTrigger aria-label="Why"><SelectValue /></SelectTrigger>
          <SelectContent>{(Object.keys(REASONS) as CommunityReportReasonV1[]).map((key) => <SelectItem key={key} value={key}>{REASONS[key]}</SelectItem>)}</SelectContent>
        </Select>
      </div>
      <div className="field">
        <label htmlFor="report-note">What you saw, if you want to say</label>
        <input id="report-note" value={note} maxLength={1000} autoComplete="off" onChange={(event) => setNote(event.target.value)} />
      </div>
      <div className="note-acts">
        <button type="submit" className="cta" disabled={busy}>{busy ? "Working" : "Send report"}</button>
        <button type="button" className="pill" disabled={busy} onClick={() => setPicked(null)}>Cancel</button>
      </div>
    </form>
  );

  return (
    <Sheet label="Community tools" onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>Community tools</h3></div>
        <div className="scroll">
          <form className="sched-form" onSubmit={(event) => { event.preventDefault(); setPicked(null); setQ(typed.trim()); }}>
            <div className="field">
              <label htmlFor="community-q">Find a tool</label>
              <input id="community-q" value={typed} maxLength={100} spellCheck={false} autoComplete="off" onChange={(event) => setTyped(event.target.value)} />
            </div>
          </form>
          {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
          {lost ? <WarnNote role="status">{lost}</WarnNote> : null}
          {found === null ? lost ? null : <p className="a-none" role="status">Reading the community tools.</p>
            : found.length === 0 ? <p className="a-none" role="status">{q ? "No shared tool matches those words." : "Nobody has shared a tool yet."}</p> : (
              <div className="keys"><ul>{latest(found).map((pkg) => (
                <li key={pkg.id}><div className="k sign-in">
                  <span className="k-face"><span className="k-said">{toolWords(pkg.name)}</span><span className="k-tail">{pkg.description}</span><span className="k-word">Version {pkg.version} · {pkg.mine ? "Shared by you" : `By ${pkg.publisherName}`} · {pkg.class === "read" ? "Reads only" : "Changes things"}</span></span>
                  <button type="button" className="field-act" disabled={busy} onClick={() => { setRefused(null); setPicked({ pkg, act: "install" }); }}>Install</button>
                  {pkg.mine ? <button type="button" className="field-act" disabled={busy} onClick={() => void remove(pkg)}>Stop sharing</button>
                    : <button type="button" className="field-act" disabled={busy} onClick={() => { setRefused(null); setPicked({ pkg, act: "report" }); }}>Report</button>}
                </div>
                {picked?.pkg.id === pkg.id ? form : null}</li>
              ))}</ul></div>
            )}
          {next !== null ? <button type="button" className="a-more" onClick={() => void page(next)}>Show more</button> : null}
          <p className="a-note after">People share these tools through Enclavis. Enclavis does not check what each one does, so read it before you make it live. To share one of yours, open it and choose Share to community.</p>
        </div>
      </div>
    </Sheet>
  );
}
