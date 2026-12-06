import type { Attend, Health, Stage } from "./types";
import { THIS_MAC, THIS_MAC_UP } from "./platform";

/* ==================== Connect, as a thing that can be unwell ====================

   Everything in this file is about Connect itself rather than about what is
   inside it. Home says how it is doing in one word, the application menu
   offers the switches, and Diagnostics names the machinery. Those are three
   views and this is the one fact they are all views of.

   Writing it down once is what stops the three disagreeing. A header that
   reads Ready over a Diagnostics page listing a dead daemon is two claims
   about one machine, and the person reading them has no way to tell which is
   the lie. */

/* ---------------- what has gone wrong ---------------- */

/** One thing wrong with Connect itself.
 *
 *  The five lines are the five questions somebody actually has, in the order
 *  they have them, and every trouble answers all five. A state that only says
 *  what happened leaves them to guess whether their keys are gone, and they
 *  will guess the worst. */
export interface Trouble {
  id: string;
  /** What happened. */
  title: string;
  /** What still works. There is nearly always something, and saying so is the
   *  difference between a fault and a disaster. */
  works: string;
  /** What is unavailable until this is settled. */
  lost: string;
  /** Whether what they have is safe. Said plainly, every time, because it is
   *  the question underneath the other four. */
  safe: string;
  /** The one thing to do about it. One, not three: a list of options is a
   *  decision handed back to somebody who came here to be told. */
  act: string;
  /** The engineering, folded away until it is asked for. */
  tech: string;
  level: Attend["level"];
  icon: string;
  /** The recovery this action runs, where it runs one. */
  run?: string;
}

/* The eight ways Connect itself goes wrong. None of them can be produced to
   order on a working Mac, so each is written here and opened by name.

   None of them recovers by throwing anything away. Where a record cannot be
   read, Connect stops rather than write over it, and the repair says what it
   rewrites before it rewrites anything. An app that fixes itself by forgetting
   is an app that loses your work and calls it a recovery. */
export const TROUBLE: Record<string, Trouble> = {
  "slow-start": {
    id: "slow-start",
    title: "Connect is taking longer than usual to start",
    works: "Nothing is broken. Your models, keys and harnesses are where you left them.",
    lost: "Harnesses cannot reach their models or connections until it finishes.",
    safe: "Nothing has been changed or deleted.",
    act: "Give it a moment",
    tech: "connectd has been starting for 6s. It is re-reading 214 records and checking 9 connections it left open.",
    level: "Waiting", icon: "restart",
  },
  "daemon-stopped": {
    id: "daemon-stopped",
    title: "Connect stopped on its own",
    works: `Everything on ${THIS_MAC} is still here. Harnesses you opened yourself keep running without it.`,
    lost: "Those harnesses have no models and no connections until Connect is back.",
    safe: "Nothing was deleted. The last thing it wrote finished before it went.",
    act: "Start Connect",
    tech: "connectd exited with signal 9 at 14:02, 41 minutes after it started. No crash report was written.",
    level: "Blocked", icon: "power", run: "start",
  },
  "port-taken": {
    id: "port-taken",
    title: "Something else is already using Connect's address",
    works: "Your keys, connections, harnesses and skills are untouched and Connect can read all of them.",
    lost: "Connect cannot listen, so nothing can reach it, and no harness gets a model.",
    safe: "Nothing has been changed. Connect stopped before writing anything.",
    act: "Use another port",
    tech: "Binding 127.0.0.1:8787 returned EADDRINUSE. It is held by pid 6612, 'node', started at 08:51.",
    level: "Blocked", icon: "engine", run: "port",
  },
  "store-denied": {
    id: "store-denied",
    title: "Connect cannot reach your saved credentials",
    works: `Connect is running, and anything that needs no key still works, including the models on ${THIS_MAC}.`,
    lost: "Every provider and connection that needs a key is unavailable.",
    safe: "Your keys are safe and were not read. Connect asked once and did not ask again.",
    act: "Ask again",
    tech: "The macOS keychain returned errSecAuthFailed for item 'Enclavis Connect'. Connect made one request and stopped.",
    level: "Blocked", icon: "key", run: "store",
  },
  "data-unreadable": {
    id: "data-unreadable",
    title: "Connect stopped to protect its own records",
    works: "Your keys are in the keychain, not in these records, so they are unaffected.",
    lost: "Connect will not run until it can read what it keeps. Nothing is available.",
    safe: "Nothing has been deleted and nothing has been rewritten. It stopped rather than write over what it cannot read.",
    act: "Look at the records",
    tech: "A consistency check failed on connect.db: page 214 has a bad checksum. Connect opened it read only and closed it.",
    level: "Blocked", icon: "warn", run: "look",
  },
  "data-repairable": {
    id: "data-repairable",
    title: "Connect can rebuild the part of its records that is damaged",
    works: "Your keys, connections, harnesses, skills and packages were all read back whole.",
    lost: "Usage history since 3 August cannot be read and will be missing until this is done.",
    safe: "The repair copies the file aside first and rewrites only the damaged index. Nothing else is touched.",
    act: "Repair the records",
    tech: "The index on the call log is inconsistent with its table. 8,190 of 8,214 rows verify. Rebuilding the index recovers the rest.",
    level: "Waiting", icon: "warn", run: "repair",
  },
  offline: {
    id: "offline",
    title: `${THIS_MAC_UP} is offline`,
    works: `Connect is running, and every model on ${THIS_MAC} answers as usual.`,
    lost: "Providers and connections on the internet cannot be reached.",
    safe: "Nothing is wrong and nothing is lost. This is not a fault in Connect.",
    act: "Check again",
    tech: "No route to api.anthropic.com or api.openai.com. The local endpoint at 127.0.0.1:11434 answers normally.",
    level: "Degraded", icon: "offline", run: "network",
  },
  "part-unhealthy": {
    id: "part-unhealthy",
    title: "Connect restarted, and one part did not come back",
    works: "Connect, your models, your harnesses and every other connection came back and are working.",
    lost: "The connection to PostgreSQL is down, so anything that reads that database does nothing.",
    safe: "Nothing was lost in the restart. The connection's settings and its password are unchanged.",
    act: "Look at PostgreSQL",
    tech: "connectd is running as pid 5109. The pool for connection 'PostgreSQL' has 0 of 4 sockets and last errored with ECONNREFUSED.",
    level: "Degraded", icon: "connections", run: "part",
  },
};

/** The same trouble, in the shape the Needs you band and the bell already
 *  read. There is one list of things that want you, and a fault in Connect
 *  itself belongs in it beside a provider that stopped answering. Making a
 *  second band for Connect's own problems would mean two places to look. */
export const attendOf = (t: Trouble): Attend => ({
  id: t.id,
  title: t.title,
  /* The band has room for one sentence, so it carries the cost. The other
     three lines are on the page the action opens, which is where somebody has
     asked for them. */
  body: t.lost,
  level: t.level,
  self: true,
  act: t.act,
  to: { open: "diagnostics" },
  detail: t.tech,
  icon: t.icon,
});

export const troubleOf = (stage: Stage): Trouble | null =>
  (stage.trouble ? TROUBLE[stage.trouble] ?? null : null);

/* ---------------- what Diagnostics reads ---------------- */

/** How one part of Connect is doing. Three words and no more: a scale with
 *  five points on it makes somebody work out where the line is. */
export type PartState = "Working" | "Degraded" | "Unavailable";

export interface Part {
  name: string;
  state: PartState;
  note: string;
}

/** Everything Connect knows about itself, worked out from the one state the
 *  header and the menu are worked out from. Diagnostics adds no facts of its
 *  own: it is the same machine, told in the words of the machine. */
export interface Self {
  health: Health;
  because: string | null;
  version: string;
  build?: string;
  parts: Part[];
  /** The technical rows, in the order somebody troubleshooting reads them. */
  rows: Array<[string, string]>;
  /** The last thing that went wrong, redacted the way the export redacts it. */
  lastError: string | null;
  /** What support asks for. It names this install and nothing about the person
   *  using it. */
  support: string;
}

export const VERSION = "0.9.4";
export const BUILD = "2026.08.21";
export const NEXT_VERSION = "0.9.5";

/* One install, one identifier. It is a name for this copy of Connect, and it
   is deliberately not derived from the Mac, the account or the network, so
   quoting it to support gives away nothing about who is quoting it. */
const SUPPORT = "CNCT-4K2P-9WQ7-1M3D";

/* ---------------- the one thing Connect updates ---------------- */

/** A waiting Connect update, read in full before anything is installed.
 *
 *  Connect updates Connect. It does not update the models, the agents, the
 *  skills or the packages, and it says so on the review, because "update" is
 *  a word people have been trained to read as "everything". Somebody who
 *  thought this would bring their agent up to date would install it, find the
 *  agent unchanged, and conclude the update failed. */
export interface Update {
  from: string;
  to: string;
  /** What changed, in the words of somebody it happened to. */
  changed: string[];
  source: string;
  /** Whether the signature was checked and by whom. Never "verified" alone:
   *  verified against what is the whole question. */
  signature: string;
  /** Connect has to restart to swap itself. Said before, not discovered. */
  restarts: boolean;
  size: string;
}

export const UPDATE: Update = {
  from: VERSION,
  to: NEXT_VERSION,
  changed: [
    "A connection that stops answering now says so on Home instead of failing quietly the next time a harness reaches for it",
    "Usage can be exported for one range of days you choose",
    "Fixes a case where restarting left one connection down without saying which",
  ],
  source: "enclavis.ai, over HTTPS",
  signature: "Signed by Enclavis and checked against the key this copy was installed with",
  restarts: true,
  size: "38 MB",
};

const partsOf = (stage: Stage, t: Trouble | null): Part[] => {
  const down = stage.health === "Stopped" || t?.id === "data-unreadable" || t?.id === "port-taken";
  const keys = t?.id === "store-denied";
  const net = !!stage.offline || t?.id === "offline";
  return [
    {
      name: "Local service",
      state: down ? "Unavailable" : t?.id === "slow-start" ? "Degraded" : "Working",
      note: down ? "Not running" : t?.id === "slow-start" ? "Still starting" : "Running",
    },
    {
      name: "Records",
      state: t?.id === "data-unreadable" ? "Unavailable" : t?.id === "data-repairable" ? "Degraded" : "Working",
      note: t?.id === "data-unreadable"
        ? "Cannot be read. Connect has not written to them"
        : t?.id === "data-repairable" ? "Readable. One index is damaged" : "Read and verified",
    },
    {
      name: "Credential store",
      state: keys ? "Unavailable" : "Working",
      note: keys ? "Access refused. No key was read" : "macOS keychain, login",
    },
    {
      name: "Models",
      state: down ? "Unavailable" : net ? "Degraded" : "Working",
      note: down ? "Nothing is being asked" : net ? "4 local models answering, 10 unreachable" : "14 models across 5 providers, all reachable",
    },
    {
      name: "Connections",
      state: down ? "Unavailable" : t?.id === "part-unhealthy" || net ? "Degraded" : "Working",
      note: down
        ? "Nothing is connected"
        : t?.id === "part-unhealthy" ? "19 of 20 working. PostgreSQL is down"
          : net ? "Local only. The rest need the network" : "20 connections active",
    },
    {
      name: "Harnesses",
      state: down ? "Unavailable" : "Working",
      note: down ? "6 attached, none driven" : "6 harnesses attached and running",
    },
  ];
};

export const selfOf = (stage: Stage, limited: boolean): Self => {
  const t = troubleOf(stage);
  const stopped = stage.health === "Stopped";
  const rows: Array<[string, string]> = limited
    ? [
      ["Running in", "A browser tab"],
      ["Version", `Connect ${VERSION} (web)`],
      ["Local service", "Not reachable from a browser"],
      ["Records", "On the Mac running the app"],
      ["Credential store", "On the Mac running the app"],
    ]
    : [
      ["Local service", stopped ? "connectd, stopped" : `connectd, running as pid ${t?.id === "part-unhealthy" ? "5109" : "4821"}`],
      ["Listening on", t?.id === "port-taken" ? "127.0.0.1:8787, refused, in use by pid 6612" : `127.0.0.1:8787, ${THIS_MAC} only`],
      ["Started", stopped ? "Not running. Last started today at 09:04" : t?.id === "part-unhealthy" ? "Today at 14:06, after a restart" : "Today at 09:04"],
      ["Version", `Connect ${VERSION} (build ${BUILD})`],
      ["Records", "~/Library/Application Support/Enclavis/Connect/connect.db"],
      ["Credential store", t?.id === "store-denied" ? "macOS keychain, login, access refused" : "macOS keychain, login"],
      ["Harnesses attached", "6"],
    ];
  return {
    health: stage.health,
    because: stage.because ?? t?.lost ?? null,
    version: VERSION,
    build: BUILD,
    parts: partsOf(stage, t),
    rows,
    /* The last error is shown the way the export writes it: the shape of the
       failure, with the address, the account and anything typed taken out. A
       diagnostics page that quoted the request would be a diagnostics page
       nobody could safely send anywhere. */
    lastError: t ? t.tech : stage.offline ? "No route to host for 3 providers. Local models unaffected." : null,
    support: SUPPORT,
  };
};
