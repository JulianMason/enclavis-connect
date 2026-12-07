import { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { toast } from "sonner";

import type { FeedbackCategoryV1, FeedbackPreviewV1 } from "../../../../packages/connect/src/contracts/hosted-types";
import { useHolds } from "../product-control/Holds";
import { ICONS } from "./icons";
import { WarnNote } from "./Note";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "./Select";
import { Sheet } from "./Sheet";
import { Switch } from "./Switch";

const KINDS: Readonly<Record<FeedbackCategoryV1, string>> = { problem: "Something is wrong", idea: "An idea", question: "A question", other: "Something else" };

/* A note to Enclavis. The note and the diagnostics it may carry show here exactly as they are sent, after Connect takes out keys, addresses, names and paths. */
function FeedbackSheet({ onClose }: { onClose: () => void }) {
  const holds = useHolds();
  const [text, setText] = useState("");
  const [kind, setKind] = useState<FeedbackCategoryV1>();
  const [include, setInclude] = useState(false);
  const [preview, setPreview] = useState<FeedbackPreviewV1 | string>();
  const [busy, setBusy] = useState(false);
  const [refused, setRefused] = useState<string>();
  useEffect(() => {
    const wait = setTimeout(() => void holds?.feedbackPreview(text.trim()).then(setPreview, () => setPreview("Connect could not gather its diagnostics. You can still send your note.")), text ? 300 : 0);
    return () => clearTimeout(wait);
  }, [holds !== null, text]);
  if (!holds) return null;
  const shown = typeof preview === "object" ? preview : undefined;
  const send = async () => {
    setBusy(true);
    setRefused(undefined);
    const why = await holds.sendFeedback({ text: text.trim(), ...(kind ? { category: kind } : {}), ...(include && shown ? { diagnostics: shown.diagnostics } : {}) });
    setBusy(false);
    if (why !== undefined) { setRefused(why); return; }
    toast("Thank you. Enclavis has your note.");
    onClose();
  };
  return (
    <Sheet label="Send feedback" onClose={onClose}>
      <div className="panel acct-sheet">
        <div className="body-top"><h3>Send feedback</h3></div>
        <div className="scroll">
          <form className="sched-form" onSubmit={(event) => { event.preventDefault(); void send(); }}>
            {refused ? <WarnNote role="alert">{refused}</WarnNote> : null}
            <div className="field">
              <label htmlFor="feedback-text">Your note</label>
              <textarea id="feedback-text" value={text} maxLength={8000} onChange={(event) => setText(event.target.value)} />
            </div>
            <div className="sched-line">
              <span className="k-said">Kind</span>
              <Select {...(kind ? { value: kind } : {})} onValueChange={(value) => setKind(value as FeedbackCategoryV1)}>
                <SelectTrigger aria-label="Kind"><SelectValue placeholder="Choose, if you want" /></SelectTrigger>
                <SelectContent>{(Object.keys(KINDS) as FeedbackCategoryV1[]).map((key) => <SelectItem key={key} value={key}>{KINDS[key]}</SelectItem>)}</SelectContent>
              </Select>
            </div>
            <div className="sched-line">
              <span className="k-said" id="feedback-include">Add diagnostics</span>
              <Switch aria-labelledby="feedback-include" checked={include} disabled={!shown} onCheckedChange={setInclude} />
            </div>
            {typeof preview === "string" ? <p className="k-said">{preview}</p> : null}
            {shown && (shown.text || include) ? (
              <section className="acct-diff wraps" aria-label="What is sent">
                <h4>This is sent as it shows here</h4>
                {shown.text ? <pre>{shown.text}</pre> : null}
                {include ? <pre>{JSON.stringify(shown.diagnostics, null, 2)}</pre> : null}
              </section>
            ) : null}
            <p className="k-said">{shown?.signedIn === false ? "You are not signed in, so Enclavis cannot reply." : "Enclavis sees your account with the note, so it can reply."} Do not put keys or passwords in your note.</p>
            <div className="note-acts">
              <button type="submit" className="cta" disabled={busy || text.trim() === ""}>{busy ? "Working" : "Send"}</button>
              <button type="button" className="pill" disabled={busy} onClick={onClose}>Cancel</button>
            </div>
          </form>
        </div>
      </div>
    </Sheet>
  );
}

/** The Settings row that opens the note to Enclavis. */
export function Feedback() {
  const holds = useHolds();
  const [open, setOpen] = useState(false);
  if (!holds) return null;
  return (
    <div className="set" data-find="set-feedback">{ICONS.doctor}<span>Send feedback<small>Tell Enclavis what works and what to change.</small></span>
      <span className="act-row"><button type="button" className="btn" onClick={() => setOpen(true)}>Write a note</button></span>
      {open ? createPortal(<FeedbackSheet onClose={() => setOpen(false)} />, document.body) : null}
    </div>
  );
}
