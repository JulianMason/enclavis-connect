import { useEffect, useState } from "react";

import type { ClaudeSignInV1 } from "../../../../packages/connect/src/contracts/workbench-types";
import { CopyName, WarnNote } from "../ui/Note";
import { useOnce } from "../ui/use-once";
import { Box } from "./ClientCredentials";
import { installHarness } from "./setup-run";
import type { ControlTransport } from "./types";

const PLAN = "Your Claude Pro or Max plan, through Claude Code. Claude Code agents use it. Other apps through Connect need an API key.";

/* Sign in with Claude is Claude Code's own sign in. Connect starts it and shows its page; Claude Code keeps the sign in. */
export function ClaudeSignIn({ transport, refresh, onDone }: { transport: ControlTransport; refresh: () => Promise<void>; onDone: () => void }) {
  const [said, setSaid] = useState<ClaudeSignInV1>();
  const [missed, setMissed] = useState(false);
  const [code, setCode] = useState("");
  const { working, once } = useOnce();
  const ask = (input: { code?: string } = {}) => transport.action<ClaudeSignInV1>({ schema: "connect.control.v1", actionId: "agents.claude_sign_in", operation: "commit", input });
  const heard = async (next: ClaudeSignInV1) => { setSaid(next); if (next.status === "signed_in") await refresh(); };
  const start = () => once(async () => {
    try {
      const next = await ask();
      await heard(next);
      if (next.status === "link") setMissed(!await transport.openAuthorization(next.url).catch(() => false));
    } catch (error) { setSaid({ schema: "ClaudeSignInV1", status: "refused", cause: error instanceof Error ? error.message : "Connect could not start Claude Code's sign in. Try again." }); }
  });
  const finish = () => once(async () => {
    try { await heard(await ask({ code: code.trim() })); setCode(""); }
    catch (error) { setSaid({ schema: "ClaudeSignInV1", status: "refused", cause: error instanceof Error ? error.message : "Claude Code did not finish signing in. Try again." }); }
  });
  /* A page that sends the person back to Claude Code finishes by itself, so Connect asks again until it has. */
  const waitsAlone = said?.status === "link" && !said.code;
  useEffect(() => {
    if (!waitsAlone) return;
    const beat = setInterval(() => void ask().then((next) => { if (next.status !== "link") void heard(next); }).catch(() => undefined), 3000);
    return () => clearInterval(beat);
  }, [waitsAlone]);

  /* The sheet's own row of buttons gives way to this one, so Cancel sits with the rest. */
  const cancel = <button className="pill" type="button" onClick={onDone}>Cancel</button>;
  if (said?.status === "signed_in") return <>
    <p className="ask" role="status">Claude Code is signed in with your Claude plan. Claude Code agents can use Claude models now.</p>
    <p className="field-note">Other apps through Connect need an API key.</p>
    <div className="note-acts"><button className="cta" type="button" onClick={onDone}>Done</button></div>
  </>;
  if (said?.status === "not_installed") return <>
    <WarnNote role="status">Claude Code is not on this computer. Install it, then sign in.</WarnNote>
    <div className="note-acts">
      <button className="cta" type="button" onClick={() => void installHarness("Claude Code", undefined, refresh)}>Get Claude Code</button>
      <button className="pill" type="button" aria-busy={working} disabled={working} onClick={start}>Sign in with Claude</button>
      {cancel}
    </div>
  </>;
  if (said?.status === "link") return <>
    {missed ? <WarnNote role="alert" fix={<CopyName name={said.url} label="Copy link" className="pill" />}>Your browser did not open.</WarnNote>
      : <p className="ask" role="status">{said.code ? "Sign in on the Claude page in your browser. It then shows a code. Paste it here." : "Sign in on the Claude page in your browser. This finishes by itself."}</p>}
    {said.code ? <Box id="claude-code" label="Code from Claude"><input id="claude-code" value={code} onChange={(event) => setCode(event.target.value)} autoComplete="off" spellCheck={false} /></Box> : null}
    <div className="note-acts">
      {said.code ? <button className="cta" type="button" aria-busy={working} disabled={working || !/^\S+$/.test(code.trim())} onClick={finish}>Finish</button> : null}
      <button className="pill" type="button" onClick={() => void transport.openAuthorization(said.url).then((ok) => setMissed(!ok)).catch(() => setMissed(true))}>Open the page again</button>
      {cancel}
    </div>
  </>;
  return <>
    <p className="ask">{PLAN}</p>
    {said?.status === "refused" ? <WarnNote role="alert">{said.cause}</WarnNote> : null}
    <div className="note-acts"><button className="cta" type="button" data-first="" aria-busy={working} disabled={working} onClick={start}>{working ? <><span className="spin" aria-hidden="true" />Starting Claude Code</> : said ? "Try again" : "Sign in with Claude"}</button>{cancel}</div>
  </>;
}
