import { useEffect, useRef, useState } from "react";

import { unCap } from "../data/say";
import { say } from "../data/say-more";
import type { FlowStep, Option, Running, Values } from "../flows/types";
import { Browse } from "./Browse";
import { Face, Waiting } from "./Cluster";
import { markIn } from "./icons";

interface FlowPanelProps {
  flow: Running;
  onSet: (flow: Running) => void;
  onOut: () => void;
  /** Out of the whole flow, not back one question. A snag that offers to
   *  leave has to actually leave: stepping back put the reader on the very
   *  question they had just answered, which reads as the window refusing. */
  onShut: () => void;
  /** Leaving a step that ended badly. Closing the panel is not the same as
   *  nothing having happened: the machine is wherever the failure left it, and
   *  the window has to say so. */
  onQuit: (flow: Running) => void;
  onEnd: (flow: Running, values: Values) => void;
  /** Out of this flow and into the one that adds to a section. A step that
   *  says no agent can take a skill has to be able to offer attaching one. */
  onGo: (key: string) => void;
  shadow: string;
}

/* The panel a flow runs in. It keeps the header line of the list, so the
   window never jumps when a button turns into a question. */
export function FlowPanel({ flow, onSet, onOut, onShut, onQuit, onEnd, onGo, shadow }: FlowPanelProps) {
  const s = flow.steps[flow.step]!;
  const [text, setText] = useState("");
  const [on, setOn] = useState<string[]>([]);
  const [busy, setBusy] = useState(false);
  /* How many of a wait's named checks have landed so far. */
  const [lit, setLit] = useState(0);
  /* Where a handoff has got to: asking, away in your browser, back, or stopped
     without an answer. It is held here and not in the flow, because it is the
     one step that leaves the window and has to be able to start again. */
  const [hand, setHand] = useState<"ask" | "away" | "in" | "lost">("ask");
  /* Which account the provider handed back, where the provider was the one
     asked. Held beside the handoff because it is the handoff's answer, and the
     screen after it has to be able to read it. */
  const [back, setBack] = useState<Option | null>(null);
  /* Whether the engineering behind a failed check has been asked for. */
  const [deep, setDeep] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  /* The heading of the step you are now on. A flow replaces the whole panel
     one question at a time, and without this a screen reader stays wherever it
     was when the last button was pressed. */
  const top = useRef<HTMLHeadingElement>(null);
  /* What this check found, when it did not find what it went looking for.
     Read once here so the panel below reads it as a fact rather than calling
     it again in three places. */
  const snag = s.kind === "wait" && s.snag ? say(s.snag, flow.value) : null;
  /* The values as they stand plus the answer this step is holding, so a line
     written from the account that came back can be read before the step is
     left. */
  const held = back ? { ...flow.value, [s.id || `step${flow.step}`]: back } : flow.value;

  useEffect(() => {
    setText(s.kind === "field" ? s.value || "" : "");
    setOn(s.kind === "multi" ? s.options.filter((o) => !o.off && !o.shut).map((o) => o.name) : []);
    setHand("ask");
    setBack(null);
    setDeep(false);
    if (box.current) box.current.focus();
    else if (top.current) top.current.focus();
    if (s.kind !== "wait") { setBusy(false); setLit(0); return; }
    /* Long enough to read what is happening, short enough to stay honest. */
    setBusy(true);
    setLit(0);
    /* A wait made of named checks takes as long as it has checks, and each one
       lands on its own rather than all of them arriving with the spinner. */
    const list = s.list || [];
    const beat = 420;
    const ticks = list.map((_, i) => setTimeout(() => setLit(i + 1), (i + 1) * beat));
    const timer = setTimeout(() => setBusy(false), list.length ? list.length * beat + 200 : 1100);
    return () => { ticks.forEach(clearTimeout); clearTimeout(timer); };
  }, [flow.step, flow.steps]);

  /* Your browser takes a while, and Connect has no say in how long. Here it is
     a fixed beat; in the real thing the wait ends when the answer arrives or
     the sign in runs out of time. */
  useEffect(() => {
    /* A page waiting on a person does not settle on a timer. Where the
       provider's own account rows are on screen, the answer is the row that
       gets pressed. */
    if (hand !== "away" || (s.kind === "hand" && s.away?.length)) return;
    const timer = setTimeout(() => setHand("in"), 2600);
    return () => clearTimeout(timer);
  }, [hand, s]);

  /* A pick can decide what comes next, so the rest of the line is written
     as you walk it. */
  const go = (value: unknown) => {
    /* What a step's own "then" takes depends on the step: a pick hands it the
       row, a multi hands it the names ticked. The panel does not care which,
       only that the answer it just took is what gets handed back. */
    const grown = "then" in s && s.then ? (s.then as (v: any) => FlowStep[])(value) : [];
    const steps = grown.length
      ? [...flow.steps.slice(0, flow.step + 1), ...grown, ...flow.steps.slice(flow.step + 1)]
      : flow.steps;
    const carried = { ...flow.value, [s.id || `step${flow.step}`]: value };
    if (flow.step + 1 >= steps.length) onEnd(flow, carried);
    else onSet({ ...flow, steps, step: flow.step + 1, value: carried });
  };

  const toggle = (name: string) => setOn(on.includes(name) ? on.filter((n) => n !== name) : [...on, name]);

  /* A row you choose and a row you tick are two different controls, and they
     used to be the same one. A tick that only draws itself tells a screen
     reader nothing about whether it is on. */
  const option = (o: Option, chosen: boolean | undefined, act: () => void) => (
    <li
      key={o.name} className={`go${o.shut ? " shut" : ""}`} tabIndex={o.shut ? -1 : 0}
      role={chosen === undefined ? "button" : "checkbox"}
      {...(chosen === undefined ? {} : { "aria-checked": o.shut ? false : chosen })}
      {...(o.shut ? { "aria-disabled": true } : {})}
      onClick={o.shut ? undefined : act}
      onKeyDown={(e) => {
        if (o.shut) return;
        if (e.key === "Enter" || e.key === " ") { e.preventDefault(); act(); }
      }}
    >
      <div className="row-face">
        <Face item={o} />
        <h4>{typeof o.show === "string" ? o.show : o.name}</h4>
      </div>
      {chosen === undefined
        ? (
          /* Chosen already, and still itself. The dot used to stand where the
             note stood, so the one account a package reads was the one row on
             the page that would not say which mailbox it was. */
          <span className="row-end">
            {o.note ? <span className="note">{o.note}</span> : null}
            {o.on ? <span className="beat" role="img" aria-label="Connected" /> : null}
          </span>
        )
        : (
          /* A row you are ticking still says its one fact. The tick used to
             take the note's place, which left the models question asking
             which to keep and telling you nothing to keep them by. */
          <span className="row-end">
            {o.note ? <span className="note">{o.note}</span> : null}
            {/* A row that cannot be ticked wears no tick. An empty box beside
                it reads as a thing you forgot to choose. */}
            {o.shut ? null : <span className={`tick${chosen ? " on" : ""}`} aria-hidden={true} />}
          </span>
        )}
    </li>
  );

  return (
    <div className="panel" key={`f:${flow.title}:${flow.step}`}>
      <div className="body-top">
        <h3 ref={top} tabIndex={-1}>{flow.title}</h3>
        {/* The way back is the arrow in the gutter, the same one every page
            has, so the only word left to say here is the one it cannot: stop
            altogether. */}
        {flow.step ? null : <button className="add quiet" onClick={onOut}>Cancel</button>}
      </div>
      {/* A check that has failed drops its own title. Leaving "Checking" over
          a line saying the check is over was the window talking past itself. */}
      {s.title && !snag ? <p className="ask">{say(s.title, flow.value)}</p> : null}

      {s.kind === "pick" ? (
        s.find ? (
          /* A list you walk by typing or by shelf is the same list the
             Connections page shows, so it is the same component. */
          <Browse
            options={s.options} shelves={s.shelves} seat={s.seat}
            tail={s.tail} page={s.page} wide={s.wide} onPick={go}
          />
        ) : (
          <ul className="rows">{s.options.map((o) => option(o, undefined, () => go(o)))}</ul>
        )
      ) : null}

      {s.kind === "multi" ? (
        <>
          <ul className="rows" role="group">
            {s.options.map((o) => option(o, on.includes(o.name), () => toggle(o.name)))}
          </ul>
          {/* Some questions have a floor. Saying what is missing beats a
              button that is dead for a reason nobody can see. */}
          {on.length < (s.least ?? 0) ? <p className="hand-not" role="alert">{s.needs}</p> : null}
          <button
            className="cta" disabled={on.length < (s.least ?? 0)} onClick={() => go(on)}
          >{say(s.cta ?? "", flow.value)}</button>
        </>
      ) : null}

      {s.kind === "field" ? (
        <>
          <div className="field">
            <label htmlFor="flow-field">{s.label}</label>
            <input
              id="flow-field" ref={box}
              type={s.secret ? "password" : "text"}
              value={text}
              placeholder={s.placeholder || ""}
              spellCheck={false}
              autoComplete="off"
              onChange={(e) => setText(e.target.value)}
              onKeyDown={(e) => { if (e.key === "Enter" && text.trim()) go(text.trim()); }}
              {...(s.note ? { "aria-describedby": "flow-field-note" } : {})}
            />
          </div>
          {s.note ? <p className="field-note" id="flow-field-note">{s.note}</p> : null}
          <button className="cta" disabled={!s.mayBeBlank && !text.trim()} onClick={() => go(text.trim())}>{say(s.cta ?? "", flow.value)}</button>
        </>
      ) : null}

      {s.kind === "wait" ? (
        snag && !busy ? (
          /* A check that ended badly. It says what happened, what it costs,
             and the one thing to do, and it folds the port and the code away
             until they are asked for: the same three parts a thing that needs
             you wears on Home, because it is the same fact caught earlier.

             The way out steps back to the question that produced this, so a
             retry is a fresh answer rather than a second press on the same
             one. */
          <div className="snag" role="status" aria-live="polite">
            <p className="working">
              <span className="beat off" />
              {snag.say}
            </p>
            <p className="hand-not">{snag.why}</p>
            {snag.tech ? (
              <>
                <button
                  className="a-more" aria-expanded={deep}
                  onClick={() => setDeep(!deep)}
                >{deep ? "Hide the technical detail" : "Technical detail"}</button>
                {deep ? <p className="at-tech">{snag.tech}</p> : null}
              </>
            ) : null}
            <div className="note-acts">
              <button className="pill" onClick={() => onSet({ ...flow, step: Math.max(0, flow.step - 1) })}>
                {snag.fix}
              </button>
              {/* Carrying on in spite of what was found. This is never a way
                  out: a way out that shares its wording with the way out below
                  would be one word standing for two different machine states.
                  A failed update restart wrote Stopped down one of those and
                  left Home saying Connect was running down the other. */}
              {snag.on
                ? <button className="pill" onClick={() => onEnd(flow, { ...flow.value, snag })}>{snag.on}</button>
                : null}
              {/* The one way out, and it applies what the failure left behind
                  before it closes. */}
              <button className="pill" onClick={() => onQuit(flow)}>Leave it</button>
            </div>
          </div>
        ) : (
          <>
            <p className="working" role="status" aria-live="polite">
              <span className={`beat${busy ? "" : " done"}`} />
              {busy ? say(s.working, flow.value) : say(s.done, flow.value)}
            </p>
            {s.list ? (
              <ul className="ticks" role="status" aria-live="polite">
                {s.list.map((line, i) => (
                  <li key={line} className={i < lit ? "on" : ""}>
                    <span className="tick" aria-hidden={true} />{line}
                  </li>
                ))}
              </ul>
            ) : null}
            <button className="cta" disabled={busy} onClick={() => go(true)}>{say(s.cta ?? "", flow.value)}</button>
          </>
        )
      ) : null}

      {s.kind === "note" ? (() => {
        const moreLines: string[] = s.more ? say(s.more, flow.value) : [];
        return (
        <>
          <ul className="lines">{say(s.lines, flow.value).map((line: string) => <li key={line}>{line}</li>)}</ul>
          {/* The same fold a failed check uses for its port and its code, for
              the same reason: the person who wants a digest knows to ask, and
              the person who does not is reading two lines above it. */}
          {moreLines.length ? (
            <>
              <button className="a-more" aria-expanded={deep} onClick={() => setDeep(!deep)}>
                {/* Lowering only the first letter. Lowering the whole phrase
                    turned "What Connect found" into "what connect found", which
                    is the product's own name spelled wrong on its own button. */}
                {deep ? `Hide ${unCap(s.moreWord || "technical details")}` : (s.moreWord || "Technical details")}
              </button>
              {deep ? <ul className="lines quiet">{moreLines.map((line: string) => <li key={line}>{line}</li>)}</ul> : null}
            </>
          ) : null}
          {/* A note that leads somewhere puts the way on first and the way out
              beside it, because Close was the only button on a screen whose
              whole point was that something else has to happen first. */}
          {s.go ? (
            <div className="note-acts">
              <button className="cta" onClick={() => onGo(s.go as string)}>{say(s.cta ?? "", flow.value)}</button>
              <button className="pill" onClick={onShut}>{s.shut ?? "Close"}</button>
            </div>
          ) : s.no ? (
            /* Two answers to one question, side by side. The refusal is the
               quiet one and it is still an answer: it walks on to its own
               ending rather than closing the panel. */
            <div className="note-acts">
              <button className={`cta${s.danger ? " hot" : ""}`} onClick={() => go(true)}>{say(s.cta ?? "", flow.value)}</button>
              <button className="pill" onClick={() => go(false)}>{s.no}</button>
            </div>
          ) : (
            <button
              className={`cta${s.danger ? " hot" : ""}`}
              onClick={() => (s.stop ? onEnd(flow, { ...flow.value, stop: s.stop }) : go(true))}
            >{say(s.cta ?? "", flow.value)}</button>
          )}
        </>
        );
      })() : null}

      {/* The one step that leaves the window. Connect says what it is about to
          ask for and what it will not touch, then stands aside: the sign in
          page is your provider's, and Connect never sees your password. */}
      {s.kind === "hand" ? (
        <>
          {hand === "ask" ? (
            <div className="hand" key="ask">
              <div className="hand-who">
                {s.face ? <span className="ava solo">{markIn(s.face)}</span> : null}
                <h4>{say(s.head, flow.value)}</h4>
              </div>
              <p className="hand-not">{say(s.not, flow.value)}</p>
              <button className="cta" onClick={() => setHand("away")}>{say(s.cta ?? "", flow.value) || "Open the browser"}</button>
            </div>
          ) : null}

          {/* Away in your browser. Where the mock can stand in for the
              provider's page, its account rows are shown here, because which
              account comes back is chosen there and nowhere else. */}
          {hand === "away" ? (
            <div className="hand" key="away">
              {s.away?.length ? (
                <>
                  <p className="hand-say">{s.awaySay || `Choose an account on the ${say(s.ask, flow.value)} page`}</p>
                  <ul className="rows">
                    {s.away.map((o) => option(o, undefined, () => { setBack(o); setHand("in"); }))}
                  </ul>
                </>
              ) : (
                <>
                  <Waiting shadow={shadow} />
                  <p className="hand-say">Waiting for your browser</p>
                  <p className="hand-not">Finish on the {say(s.ask, flow.value)} page. This window will settle on its own.</p>
                </>
              )}
              <div className="note-acts one">
                <button className="pill" onClick={() => setHand("lost")}>Cancel</button>
              </div>
            </div>
          ) : null}

          {hand === "in" ? (
            <div className="hand" key="in">
              <Waiting shadow={shadow} home={true} />
              <p className="hand-say">{say(s.done, held)}</p>
              <p className="hand-not">{s.after || "Connect holds the pass, not your password. You can take it back at any time."}</p>
              <button className="cta" onClick={() => go(back ?? true)}>Next</button>
            </div>
          ) : null}

          {/* Three ways this ends without an answer, and they look the same from
              here: Connect is told nothing either way. So it says all three
              rather than guess at one. */}
          {hand === "lost" ? (
            <div className="hand" key="lost">
              <p className="hand-say off">Sign in stopped</p>
              <p className="a-head">Connect is not told which</p>
              <ul className="lines">
                <li>You closed the page before it finished</li>
                <li>You said no on the {say(s.ask, flow.value)} page</li>
                <li>It waited too long and the link went stale</li>
              </ul>
              <p className="hand-not">Nothing was kept. Nothing changed here.</p>
              <div className="note-acts">
                <button className="pill" onClick={() => setHand("away")}>Open it again</button>
                <button className="pill" onClick={flow.step ? onOut : onShut}>{flow.step ? "Go back" : "Leave it"}</button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </div>
  );
}
