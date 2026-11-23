import type { World, Health, SectionKey } from "../data/types";
import type { AccountMood } from "../data/enclavis";

/* Every button that promises something opens a flow: a short line of steps
   in the same panel the list uses, one question each. A step is one of five
   kinds. pick: choose one of these. multi: choose any of these. field: type
   it in. wait: Connect is doing it. note: read this and say yes. hand: your
   browser is about to open. A flow can end by changing the world and landing
   you somewhere. */

/** What a step has collected so far, keyed by step id.
 *
 *  This is deliberately loose. A flow is a line of unrelated questions, and
 *  what "key" or "agents" holds depends entirely on which step asked. Naming
 *  a union of every possible bag would be a list of every flow written twice,
 *  and it would go stale the first time one changed. The steps that read a
 *  value narrow it where they read it. */
export type Values = Record<string, any>;

/** One row you can choose. Everything past `name` is what the row wears and
 *  what picking it means. */
export interface Option {
  name: string;
  /** What the row reads as, where that differs from the name it is addressed
   *  by. A connection is stored under service and account together so that a
   *  second account cannot overwrite the first, and that stored name is a key,
   *  not a heading. */
  show?: string;
  note?: string;
  logo?: string | undefined;
  mark?: string | undefined;
  icon?: string | undefined;
  /** Already on. Wears the same green pulse the rest of the window uses. */
  on?: boolean;
  /** The connection a catalogue row was added as, so it reads Connected and opens that connection rather than adding it again. */
  connected?: string;
  /** Starts unticked in a multi step. */
  off?: boolean;
  /** Cannot be ticked at all, and says why in its note. A connection nobody
   *  has added yet is not access an agent can be granted, and offering it as a
   *  ticked box meant the setup check went on to report that access as
   *  verified. Shown rather than hidden, because a missing row is a question
   *  nobody can answer. */
  shut?: boolean;
  [more: string]: unknown;
}

/** A word that may depend on what was picked a step ago. */
export type Said<T> = T | ((values: Values) => T);

interface Base {
  id?: string;
  title?: Said<string>;
  /** Said as well, because a screen that turns out to have nothing to apply
   *  must not still offer to apply it. */
  cta?: Said<string>;
}

export interface PickStep extends Base {
  kind: "pick";
  options: Option[];
  /** Turns the list into something you type at rather than scroll. */
  find?: boolean;
  shelves?: Array<{ name: string; held: number }>;
  tail?: Option[];
  seat?: string;
  wide?: boolean;
  page?: number;
  then?: (picked: any) => FlowStep[];
}

export interface MultiStep extends Base {
  kind: "multi";
  options: Option[];
  /** What ticking these opens next. A pick can already write the rest of the
   *  line, and a set of ticks needs it for the same reason: the next question
   *  is often about what was just chosen. */
  then?: (picked: string[]) => FlowStep[];
  /** How few may be ticked and still be an answer. A models question that
   *  takes none is a question whose answer is an agent that cannot think, and
   *  it used to finish as Ready. The panel says what is missing rather than
   *  refusing in silence. */
  least?: number;
  /** What to say when fewer than `least` are ticked. */
  needs?: string;
}

export interface FieldStep extends Base {
  kind: "field";
  /** Required here, where `Base` leaves it optional. A field step draws its
   *  button unconditionally, so a step that forgot the word drew a button with
   *  no name in it: nothing to read and nothing for a screen reader to say. */
  cta: string;
  label: string;
  placeholder?: string;
  value?: string;
  /** One line under the box, for a field whose point is not obvious from its
   *  label. A box asking for a name has to say who the name is for, or half
   *  the people typing in it think the provider will see it. */
  note?: string;
  /** Held back from the screen, because the whole of it is a secret. */
  secret?: boolean;
  /** An empty box is an answer here, not a missing one. A key or a file path
   *  has nothing to mean when it is blank, so blank cannot be sent. A name
   *  somebody wrote and now wants gone is blank on purpose, and refusing it
   *  leaves them with no way back to what was there before. */
  mayBeBlank?: boolean;
  /** What typing it opens next. A pasted address is a question whose answer
   *  decides the rest of the journey: one address is a package to review, and
   *  the next is a bundle to refuse. Writing both lines in advance would mean
   *  showing somebody a refusal for something that was never wrong. */
  then?: (typed: string) => FlowStep[];
}

/** What a check found, when it did not find what it went looking for. The
 *  shape is the one the rest of the window already uses for trouble: what
 *  happened, what it costs, the engineering folded away, and the one thing to
 *  do about it. */
export interface Snag {
  /** What happened, in the words a person would use. */
  say: string;
  /** What it costs them. One line. */
  why: string;
  /** The port, the code, the path. Folded until it is asked for, because a
   *  person who cannot sign in is not helped by a status code and a person
   *  who wants the status code knows to ask. */
  tech?: string;
  /** The way out, and it always steps back to the question that produced
   *  this, so a retry is a retry and not a second guess at the same answer. */
  fix: string;
  /** The way on, for the checks that failed at something other than the way
   *  in. A place with no models on it is still a place you may want.
   *
   *  This is only ever carrying on in spite of what was found. It is never a
   *  way out: the way out is one button, worded once, that applies what the
   *  failure left behind. Two buttons reading "Leave it" meant one word
   *  standing for two different machine states. */
  on?: string;
}

export interface WaitStep extends Base {
  kind: "wait";
  working: Said<string>;
  done: Said<string>;
  /** The checks this wait is actually made of, ticked one at a time. A setup
   *  that writes a config, checks the models, checks the tools and reads the
   *  skills is four promises, and one spinner over the top of them is a claim
   *  nobody can check. */
  list?: string[];
  /** What this check finds when it goes badly. A wait with none cannot fail. */
  snag?: Said<Snag | null>;
}

export interface NoteStep extends Base {
  kind: "note";
  /** Said, rather than fixed, because a note that reads back what you just
   *  chose is the only honest form of approval: a fixed list can only
   *  describe the flow, never the answer. */
  lines: Said<string[]>;
  danger?: boolean;
  /** A second list, folded away until it is asked for. A skill's licence,
   *  version and digest belong to the person who wants them and nobody else,
   *  and putting them on the face of the step buried the two lines that
   *  actually decide anything. */
  more?: Said<string[]>;
  /** What the fold calls itself. */
  moreWord?: string;
  /** Where the button leads, when reading this is not the end of it. A note
   *  that explains why nothing can be done here and then offers only Close is
   *  a dead end: the reader has to work out for themselves which journey to
   *  go and start. Pressing it leaves this flow and opens that one. */
  go?: SectionKey;
  /** The quiet way out beside it. Only a note with somewhere to go has two
   *  buttons, because a note with one is already the way out. */
  shut?: string;
  /** The second answer, where reading this is a decision rather than an
   *  acknowledgement. Approving and denying are two answers to one question
   *  and they belong on one screen: putting the refusal a step later would
   *  make Deny look like a way of leaving rather than a way of answering. */
  no?: string;
  /** What each answer opens next. True is the button, false is `no`. */
  then?: (ok: boolean) => FlowStep[];
  /** Finish the flow here, and land on this. A note that says the answer
   *  already exists has nothing left to ask, and walking on through the
   *  questions after it would be Connect collecting answers it has already
   *  decided to throw away. The flow's own end reads this. */
  stop?: string;
}

/** The handoff to your browser. It says the name of the door, one line about
 *  what it costs you, and gets out of the way, because the provider's own
 *  consent screen is the one that grants. */
export interface HandStep extends Base {
  kind: "hand";
  ask: string;
  face: { logo?: string; mark?: string; icon?: string } | null;
  head: string;
  not: Said<string>;
  done: Said<string>;
  after: string;
  /** The provider's own account chooser, standing where the browser would be.
   *
   *  Connect does not decide which account comes back. The person does, on the
   *  provider's page, and one of the accounts they can choose is one they have
   *  already connected. The mock used to hand back the next address nobody had
   *  used, which is the one return the arbitration below never sees. */
  away?: Option[];
  /** What that page says above its rows. */
  awaySay?: string;
  /** What the returned account opens next. An account already connected here
   *  ends the journey with the result rather than walking on to a review of a
   *  row that will not be written. */
  then?: (picked: any) => FlowStep[];
}

export type FlowStep = PickStep | MultiStep | FieldStep | WaitStep | NoteStep | HandStep;

export interface Flow {
  title: string;
  steps: FlowStep[];
  /** What the flow already knows, because of where it was opened from. */
  seed?: Values | undefined;
  /** Where to land when it finishes, when that is known before it runs. */
  land?: string | null;
  section?: string;
  /** What Connect itself is once this flow has run, for the two flows that
   *  change it. Everything else leaves the machine as it found it. */
  becomes?: Health;
  /** A flow ends by handing back the world it made. It may also hand back
   *  where the Enclavis Account now stands, for the one flow that ends an
   *  account. Nothing else in the product signs anybody in or out, and it is
   *  returned rather than declared on the flow so that answering "no" on the
   *  last screen leaves the account exactly as it was. */
  end?: (world: World, values: Values) => { world: World; land?: string | null; signs?: AccountMood };
}

/** A flow part way along: which step you are on, and what the steps before it
 *  collected. A pick can write the rest of the line, so the steps are carried
 *  here rather than read back off the builder. */
export interface Running extends Flow {
  step: number;
  value: Values;
}
