import { useState } from "react";

import type { HarnessQuestionV1 } from "../../../../packages/connect/src/contracts/types";
import { WarnNote } from "../ui/Note";
import { useOnce } from "../ui/use-once";
import type { ControlTransport } from "./types";

/** A harness's own question for the person: one choice or one typed answer for each question, sent back to the harness as it is. */
export function HarnessQuestion({ question, transport, onDone }: { question: HarnessQuestionV1; transport: ControlTransport; onDone: () => void }) {
  const [answers, setAnswers] = useState<readonly string[]>(() => question.questions.map(() => ""));
  const [message, setMessage] = useState<string | null>(null);
  const { working, once } = useOnce();
  const title = `${question.harness} asks you`;
  const choose = (at: number, value: string) => setAnswers((current) => current.map((each, index) => index === at ? value : each));
  const ready = answers.every((each) => each.trim().length > 0);

  const send = async (given: readonly string[] | undefined) => {
    setMessage(null);
    try {
      await transport.action({ schema: "connect.control.v1", actionId: "questions.answer", operation: "commit", input: { id: question.id, ...(given === undefined ? {} : { answers: given.map((each) => each.trim()) }) } });
      onDone();
    } catch (error) { setMessage(error instanceof Error ? error.message : `Connect did not answer, so ${question.harness} may still wait. Try again.`); }
  };

  return <div className="panel" aria-label={title}>
    <div className="body-top"><h3>{title}</h3></div>
    {message ? <WarnNote>{message}</WarnNote> : null}
    <form className="scroll" onSubmit={(event) => { event.preventDefault(); if (ready) once(() => send(answers)); }}>
      <p className="field-note">{question.harness} waits in {question.folder} until you answer.</p>
      {question.questions.map((asked, at) => {
        const picked = asked.options.find((option) => option.label === answers[at]);
        return <div className="field" key={at}>
          <label id={`question-${at}`} htmlFor={`question-own-${at}`}>{asked.topic ? `${asked.topic}: ${asked.question}` : asked.question}</label>
          {asked.options.length > 0 ? <div className="seg" role="group" aria-labelledby={`question-${at}`}>{asked.options.map((option) => <button key={option.label} type="button" aria-pressed={answers[at] === option.label} disabled={working} onClick={() => choose(at, option.label)}>{option.label}</button>)}</div> : null}
          {picked?.description ? <p className="field-note">{picked.description}</p> : null}
          <input id={`question-own-${at}`} placeholder={asked.options.length > 0 ? "Or type your own answer" : "Your answer"} value={picked ? "" : answers[at]} disabled={working} maxLength={4_000} onChange={(event) => choose(at, event.target.value)} />
        </div>;
      })}
      <div className="note-acts">
        <button className="cta" type="submit" aria-busy={working} disabled={working || !ready}>Send answer</button>
        <button className="pill" type="button" disabled={working} onClick={() => once(() => send(undefined))}>Decline</button>
      </div>
    </form>
  </div>;
}
