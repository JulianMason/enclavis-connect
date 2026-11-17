import type { Health, SignedState, World } from "../data/types";
import type { Flow, FlowStep } from "./types";

/* ---------------- starting, stopping and leaving ---------------- */

/* Every one of these changes something a person cares about, so every one of
   them says what changes before it happens, in the words of the thing that is
   lost rather than the thing that is run. Nobody is helped by "terminating
   connectd". They are helped by "your agents lose their models". */

const land = (w: World) => ({ world: w, land: null });

/* ---------------- stopping ---------------- */

/* What stops is said in the words of what is lost, not of what is run. Nobody
   is helped by "terminating connectd". They are helped by knowing their
   agents lose their models, that work in flight may stop, and that not one
   thing they set up goes anywhere. */
const stopping: Flow = {
  title: "Stop Connect",
  becomes: "Stopped",
  steps: [
    {
      kind: "note", title: "Here is what stops and what stays.",
      lines: [
        "Your harnesses lose their Connect models and their connections until you start it again",
        "Work a harness is doing right now may stop where it is",
        "Nothing is deleted",
        "Your models, keys, connections, skills, packages and harness settings all stay exactly as they are",
      ],
      cta: "Stop it",
    },
    { kind: "wait", title: "Stopping", working: "Stopping Connect", done: "Connect is stopped. Everything you set up is still here.", cta: "Close" },
  ],
  end: land,
};

/* ---------------- restarting ---------------- */

/* A restart that comes back needs no ceremony. A restart that does not is the
   whole reason this is written down: it leaves the machine down, and a wait
   that ended with "Connect is ready" over a dead daemon would be the interface
   telling a comfortable lie. */
const restarting = (fails?: boolean): Flow => ({
  title: "Restart Connect",
  becomes: fails ? "Stopped" : "Ready",
  steps: [
    {
      kind: "note", title: "Here is what a restart costs.",
      lines: [
        "Work a harness is doing right now may stop where it is",
        "Nothing in your setup is removed or changed",
        "Connect comes back on its own. You do not have to start it",
      ],
      cta: "Restart it",
    },
    {
      kind: "wait", title: "Restarting",
      working: "Restarting Connect",
      /* Named steps rather than one spinner, so a restart that is merely slow
         shows which part it is slow at instead of looking hung. */
      list: ["Stop the local service", "Start it again", "Reopen your connections"],
      done: "Connect is ready. Every connection came back.",
      cta: "Close",
      snag: fails
        ? {
          say: "Connect stopped and did not come back",
          why: "Your harnesses have no models and no connections until it is running. Nothing on this Mac was deleted or changed.",
          tech: "connectd exited with status 1 four seconds after starting and wrote nothing to its log. The address it wants is free.",
          fix: "Try it again",
        }
        : null,
    },
  ],
  end: land,
});

/* ---------------- leaving ---------------- */

/* Two ways to leave, and they are not the same thing, so they are not the same
   button. The choice is the first question rather than two pills side by side
   in the ordinary run of Home, because the difference between them is the
   whole of what a person needs to think about here. */

const KEEP: FlowStep[] = [
  {
    kind: "note", title: "Here is what goes and what stays.",
    lines: [
      "The app is removed from this Mac",
      "Your keys, your connections and your harness settings stay where they are",
      "Install Connect again and everything is where you left it",
    ],
    cta: "Remove the app",
  },
  { kind: "wait", title: "Removing", working: "Removing the app", done: "The app is gone. Everything you set up is still on this Mac.", cta: "Close" },
];

/* The destructive path asks twice, and the second question cannot be answered
   by pressing the same place twice. A generic "Are you sure?" over an OK
   button is answered by muscle memory; typing the words is the one thing that
   cannot be done without reading them. */
const DROP: FlowStep[] = [
  {
    kind: "note", title: "Here is what gets deleted.",
    lines: [
      "The app is removed from this Mac",
      "Every key Connect holds for you is deleted from your keychain",
      "Every connection, every rule and all of Connect's own records go with it",
      "The harness settings Connect wrote and manages are removed",
      "This cannot be undone. There is no copy anywhere else",
    ],
    danger: true,
    cta: "Continue",
    moreWord: "What is not yours to lose here",
    more: [
      "Harnesses you installed yourself stay installed and keep working",
      "Your project files and folders are never touched",
      "Skills you keep outside Connect stay where they are",
      "Nothing is changed at any provider. Your accounts and plans are untouched",
    ],
  },
  {
    id: "sure", kind: "field",
    title: "Type Remove everything to confirm.",
    cta: "Continue",
    label: "Confirm",
    placeholder: "Remove everything",
    note: "This is the last question. Nothing has been deleted yet.",
    then: (typed: string) => (typed.trim().toLowerCase() === "remove everything"
      ? [
        {
          kind: "note", title: "Last chance to stop.",
          lines: [
            "Deleting every key, every connection and all of Connect's records",
            "This cannot be undone",
          ],
          danger: true, cta: "Delete everything",
        },
        { kind: "wait", title: "Removing", working: "Deleting everything Connect owns", done: "Everything Connect owned is gone. Your own harnesses, files and folders are untouched.", cta: "Close" },
      ]
      : [
        {
          kind: "note", title: "That did not match, so nothing was removed.",
          lines: [
            "Connect is still here and everything you set up is untouched",
            "To remove everything, the words have to be typed exactly",
          ],
          cta: "Close",
        },
      ]),
  },
];

/** Which way out. Given one, the choice is already made and the flow starts on
 *  that path; given none, the choice is the first question. */
const leaving = (as?: "keep" | "all"): Flow => ({
  title: "Remove Connect",
  steps: as === "keep" ? KEEP : as === "all" ? DROP : [
    {
      id: "how", kind: "pick",
      title: "What would you like to keep?",
      options: [
        { name: "Remove the app, keep my setup", note: "Install it again and everything is where you left it", icon: "bin" },
        { name: "Remove everything", note: "Every key, connection and record Connect owns is deleted", icon: "warn" },
      ],
      then: (picked: { name: string }) => (picked.name === "Remove everything" ? DROP : KEEP),
    },
  ],
  end: land,
});

/* Starting is not here. It asks nothing and warns about nothing, so it is not
   a flow: the window plays its own boot in place and lands on Ready. */
export type LifecycleLabel = "Stop Connect" | "Restart Connect" | "Remove Connect";

export const lifecycleFlow = (
  label: LifecycleLabel,
  how?: { fails?: boolean; as?: "keep" | "all" },
): Flow =>
  label === "Restart Connect" ? restarting(how?.fails)
    : label === "Remove Connect" ? leaving(how?.as)
      : stopping;

/* ---------------- the application menu ---------------- */

/* The seven things that are about Connect itself rather than about what is in
   it. They sit behind one button in the corner, because none of them is part
   of the ordinary run of the day and one of them deletes everything. */

export interface Action {
  label: string;
  icon: string;
  /** A page it opens, where it opens one. */
  go?: string;
  /** A flow it runs, where it runs one. */
  run?: LifecycleLabel;
  /** Starts Connect in place, which is the one lifecycle row with no flow. */
  start?: boolean;
  /** Checks for a newer Connect and offers it. */
  update?: boolean;
  /** Opens the three choices of Auto, Light and Dark beside the row. */
  appearance?: boolean;
  /** Turns Touch ID for approvals on or off. The row says "Touch ID" and its state; the full name is its accessible name. */
  touchId?: boolean;
  /** Not something a browser tab can do to the app on your Mac. */
  host?: boolean;
  danger?: boolean;
  /** Why this row cannot be used, when it cannot. A row that the host cannot
   *  honour is shown and disabled rather than quietly dropped, so a browser
   *  never pretends to be the app on your Mac. */
  off?: string;
}

/** What the account row says. Signing in is never a gate: it adds models and
 *  resources Enclavis hosts, and local Connect works without it. So the row
 *  says where you stand and nothing more. "Signing in" was ambiguous: it read
 *  as a state to someone signed out and as an offer to someone mid flow. */
export const accountWord = (signed: SignedState, who?: string): string =>
  signed === "in" ? (who ?? "Signed in") : signed === "pending" ? "Finish signing in" : "Sign in to Enclavis";

/** Stop and start are one row, because they are one switch. */
export const menuFor = (health: Health, signed: SignedState, who?: string): Action[] => [
  { label: accountWord(signed, who), icon: "who", go: "account" },
  health === "Stopped"
    ? { label: "Start Connect", icon: "power", start: true, host: true }
    : { label: "Stop Connect", icon: "power", run: "Stop Connect", host: true },
  { label: "Restart Connect", icon: "restart", run: "Restart Connect", host: true },
  { label: "Activity", icon: "activity", go: "activity" },
  { label: "Built tools", icon: "packages", go: "built" },
  { label: "Trust", icon: "key", go: "trust" },
  { label: "Appearance", icon: "appearance", appearance: true },
  { label: "Touch ID for approvals", icon: "touch", touchId: true, host: true },
  { label: "Check for updates", icon: "fresh", update: true, host: true },
  { label: "Diagnostics", icon: "doctor", go: "diagnostics" },
  { label: "Remove Connect", icon: "bin", run: "Remove Connect", host: true, danger: true },
];

/* The menu rises from the corner button as one column. A column has room for
   seven labelled rows where a row of pills has room for three, and every row
   is the same width, so the goo holds them as one body rather than a chain of
   different sized beads. */
/* The column stands on the button that opens it, so it grows upward out of
   the corner however tall the window is. */
export const MENU = { left: 74, width: 190, height: 34, pitch: 40, rise: 54 };

export const menuTop = (i: number, count: number, height: number, pitch: number = MENU.pitch): number =>
  height - MENU.rise - (count - i) * pitch;

/* In a short window the column would reach the circles above it and the goo
   would fuse the two. There the rows close up, never nearer than a row and a
   hair, so the column stays its own body below the lowest point it may reach. */
export const menuPitch = (count: number, height: number, floor: number): number =>
  Math.min(MENU.pitch, Math.max(MENU.height + 2, (height - MENU.rise - floor) / count));

/** The same menu, told the truth about where it is running. A browser tab
 *  cannot start, stop or remove the app on your Mac, so those rows stay in
 *  their places and say why. Hiding them would leave a person hunting for a
 *  button that is not missing, only unavailable.
 *
 *  The sentence is short because the line it goes on is as wide as a menu row.
 *  A longer one said the same thing and showed neither end of it. */
export const limitTo = (actions: Action[], limited: boolean): Action[] =>
  (limited
    ? actions.map((a) => (a.host ? { ...a, off: "Available in the Mac app." } : a))
    : actions);
