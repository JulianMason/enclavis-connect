import { useState } from "react";

import { type Self, type Trouble } from "../data/connect";
import { ICONS } from "./icons";

/* The technical page, and the only place the machinery is named.

   Home used to carry "connectd · pid 4821" in the corner. That line is right
   and it is useless on the screen a person opens twenty times a day: it is
   what you go and look for when something is wrong, not what you are told
   while everything is fine. So it lives here, with everything else of its
   kind, behind a menu row called Diagnostics.

   It invents nothing. Every word on it is read from the one Connect state the
   header word and the application menu are read from, so a page saying the
   records cannot be read can never sit under a header saying Ready. */

/** The five lines a fault owes the reader, in the order they want them.
 *  Everything except the last is plain English; the last is the engineering,
 *  and it stays folded until it is asked for. */
function Fault({ it, onAct }: { it: Trouble; onAct: (run: string | undefined) => void }) {
  const [deep, setDeep] = useState(false);
  return (
    <section className={`fault ${it.level.toLowerCase()}`}>
      <h4>{ICONS[it.icon]}<span>{it.title}</span></h4>
      <dl className="fault-say">
        <div><dt>What still works</dt><dd>{it.works}</dd></div>
        <div><dt>What is unavailable</dt><dd>{it.lost}</dd></div>
        <div><dt>Is anything lost</dt><dd>{it.safe}</dd></div>
      </dl>
      {/* One action. A fault that offered three would be handing the decision
          back to somebody who came here to be told what to do. */}
      <div className="fault-acts">
        <button className="cta" onClick={() => onAct(it.run)}>{it.act}</button>
        <button className="a-more" aria-expanded={deep} onClick={() => setDeep(!deep)}>
          {deep ? "Hide technical details" : "Technical details"}
        </button>
      </div>
      {deep ? <p className="fault-tech">{it.tech}</p> : null}
    </section>
  );
}

export function Diagnostics({ self, trouble, limited, onExport, onAct }: {
  self: Self;
  trouble: Trouble | null;
  limited: boolean;
  onExport: () => void;
  onAct: (run: string | undefined) => void;
}) {
  /* The engineering is folded by default. Somebody opening this page while
     everything is fine wants to know that everything is fine, and the address
     and the pid answer a question they have not asked yet. */
  const [deep, setDeep] = useState(false);
  const [copied, setCopied] = useState(false);
  const word = (state: string) => (state === "Working" ? "" : state === "Degraded" ? " warn" : " idle");

  const copy = () => {
    void navigator.clipboard?.writeText(self.support);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="panel" key="diagnostics">
      <div className="body-top">
        <h3>Diagnostics</h3>
        <button className="add" onClick={onExport}>Export diagnostics</button>
      </div>
      <p className="thing-line under">
        <span className={`state${self.health === "Ready" ? "" : self.health === "Needs attention" ? " warn" : " idle"}`}>
          {self.health}
        </span>
        <span className="thing-meta">{self.because ?? "Everything Connect knows about itself"}</span>
      </p>
      <div className="scroll">
        {trouble ? <Fault it={trouble} onAct={onAct} /> : null}

        {/* Six parts, each in one of three words. This is the summary somebody
            reads first and often only: whether the thing they came about is
            the thing that is down. */}
        <ul className="parts">
          {self.parts.map((p) => (
            <li key={p.name}>
              <span className={`state${word(p.state)}`}>{p.state}</span>
              <span className="part-name">{p.name}</span>
              <span className="part-note">{p.note}</span>
            </li>
          ))}
        </ul>

        <p className="doc-line">
          <span>Connect {self.version}</span>
          {limited ? <span className="thing-meta">Running in a browser tab</span> : self.build ? <span className="thing-meta">Build {self.build}</span> : null}
        </p>

        <button className="a-more" aria-expanded={deep} onClick={() => setDeep(!deep)}>
          {deep ? "Hide technical details" : "Technical details"}
        </button>
        {deep ? (
          <>
            <dl className="fields flat">
              {self.rows.map(([label, value]) => (
                <div key={label}><dt>{label}</dt><dd className="num">{value}</dd><span></span></div>
              ))}
              <div>
                <dt>Last error</dt>
                <dd className="num">{self.lastError ?? "None since Connect started"}</dd>
                <span></span>
              </div>
            </dl>
            {/* The one string support asks for. It names this copy of Connect
                and nothing about the person using it, so quoting it gives
                nothing away. It is copyable because reading a four group code
                aloud down a telephone is how it gets typed in wrong. */}
            <p className="doc-id">
              <span className="thing-meta">Support identifier</span>
              <code>{self.support}</code>
              <button className="a-more" onClick={copy}>{copied ? "Copied" : "Copy"}</button>
            </p>
          </>
        ) : null}

        <p className="own-note">
          An export holds versions, timings and the shape of any error, with addresses and accounts taken out.
          It holds no keys, no file contents, no prompt and no message you or a harness wrote.
        </p>
      </div>
    </div>
  );
}
