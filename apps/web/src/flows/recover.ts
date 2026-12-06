import { TROUBLE } from "../data/connect";
import type { World } from "../data/types";
import type { Flow } from "./types";
import { FINDER, THIS_MAC, YOUR_MAC, YOUR_MAC_UP } from "../data/platform";

/* ==================== putting Connect back ====================

   One rule runs through every flow here: nothing recovers by throwing
   something away. Where a record cannot be read, Connect stops rather than
   write over it; where an index has to be rebuilt, the file is copied aside
   first and the flow says so before it starts. An app that fixes itself by
   forgetting is an app that loses your work and calls it a recovery.

   The second rule is that each of these is the single action its fault named.
   The fault says what to do; this is that thing happening. */

const done = (world: World) => ({ world });

/** Another address for Connect to listen on. Nothing about the setup changes:
 *  the agents are told the new address the next time they are driven. */
const port: Flow = {
  title: "Use another port",
  becomes: "Ready",
  steps: [
    {
      kind: "note", title: "Connect will listen somewhere else.",
      lines: [
        `Connect will use 127.0.0.1:8788 instead, still on ${THIS_MAC} only`,
        "Your harnesses are given the new address the next time Connect drives them",
        "Nothing else changes, and whatever is holding 8787 is left alone",
      ],
      cta: "Use 8788",
      more: [
        "Binding 127.0.0.1:8787 returned EADDRINUSE",
        "Held by pid 6612, 'node', started at 08:51",
        "Connect will not stop another program to take a port back",
      ],
    },
    { kind: "wait", title: "Starting", working: "Starting Connect on 8788", done: "Connect is listening on 127.0.0.1:8788.", cta: "Close" },
  ],
  end: done,
};

/** Asking the credential store once more. Connect asks, it does not insist:
 *  a program that retries a refused keychain in a loop is a program that
 *  teaches people to click Allow without reading. */
const store: Flow = {
  title: "Ask again",
  becomes: "Ready",
  steps: [
    {
      kind: "note", title: "macOS will ask you to allow it.",
      lines: [
        `${YOUR_MAC_UP} shows its own request, and you answer it there`,
        "Connect asks once. If you refuse, it stops asking",
        "No key has been read, and none is read until you allow it",
      ],
      cta: "Ask macOS",
    },
    { kind: "wait", title: "Asking", working: `Waiting for ${YOUR_MAC}`, done: "Connect can reach your keys again.", cta: "Close" },
  ],
  end: done,
};

/** The one repair. It names what it copies, what it rewrites and what it
 *  leaves, before it does any of it. */
const repair: Flow = {
  title: "Repair the records",
  becomes: "Ready",
  steps: [
    {
      kind: "note", title: "Here is exactly what is rewritten.",
      lines: [
        "The whole file is copied aside first, and the copy is kept",
        "Only the damaged index on the call log is rebuilt",
        "Your keys, connections, harnesses, skills and packages are not touched",
        "Usage before 3 August is already readable and stays as it is",
      ],
      cta: "Repair it",
      more: [
        "connect.db: 8,190 of 8,214 rows on the call log verify against their table",
        "The index is rebuilt from the table, not the other way round",
        "The copy is written to connect.db.before-repair and is never deleted by Connect",
      ],
    },
    {
      kind: "wait", title: "Repairing",
      working: "Copying the file aside, then rebuilding one index",
      list: ["Copy connect.db aside", "Rebuild the call log index", "Verify every row reads back"],
      done: "The records are whole. 8,214 of 8,214 rows read back.",
      cta: "Close",
    },
  ],
  end: done,
};

/** Records that cannot be read at all. There is nothing to repair yet, so this
 *  offers the only two honest things: look at them, or send what happened. */
const look: Flow = {
  title: "Look at the records",
  steps: [
    {
      kind: "note", title: "Connect has not written to them and will not.",
      lines: [
        `The file is on ${THIS_MAC} and Connect opened it read only`,
        "Nothing has been deleted, rewritten or reset",
        "Connect will not repair what it cannot read, because a guess would overwrite the truth",
      ],
      cta: "Show me the file",
      more: [
        "~/Library/Application Support/Enclavis/Connect/connect.db",
        "Page 214 fails its checksum. The pages either side of it verify",
        "Export diagnostics from this page to send the shape of the failure without sending the records",
      ],
    },
    { kind: "wait", title: "Opening", working: "Opening the folder", done: `The folder is open in ${FINDER}.`, cta: "Close" },
  ],
  end: done,
};

/** Offline is not a fault, so this is a check rather than a repair. */
const network: Flow = {
  title: "Check again",
  steps: [
    { kind: "wait", title: "Checking", working: "Reaching for the providers you have added", done: `Still no route. The models on ${THIS_MAC} are answering normally.`, cta: "Close" },
  ],
  end: done,
};

/** One connection down after a restart. It hands over to that connection's own
 *  page, because a second place to fix a connection is a second place to look. */
const part: Flow = {
  title: "Look at PostgreSQL",
  steps: [
    {
      kind: "note", title: "This is the ordinary connection page.",
      lines: [
        "Connect itself is running and everything else came back",
        "PostgreSQL refused the connection, so anything reading that database does nothing",
        "Its settings and its password are unchanged",
      ],
      cta: "Open PostgreSQL", go: "connections", shut: "Leave it",
    },
  ],
  end: done,
};

const FLOWS: Record<string, Flow> = { port, store, repair, look, network, part };

export const recoverFlow = (run: string): Flow | null => FLOWS[run] ?? null;

/** What the recovery is called, for a caller that needs the word before the
 *  flow. Read from the same trouble the page read. */
export const recoverWord = (run: string): string =>
  Object.values(TROUBLE).find((t) => t.run === run)?.act ?? "Fix it";

/* ---------------- sending what happened ---------------- */

/** The diagnostics file. It is the one thing Connect writes about itself, and
 *  what it does not hold matters more than what it does, so the flow says the
 *  second list before it writes anything. */
export const doctorFlow = (fails?: boolean): Flow => ({
  title: "Export diagnostics",
  steps: [
    {
      kind: "note", title: "Here is what goes in the file.",
      lines: [
        "Versions, timings, and how each part of Connect is doing",
        "The shape of any error, with addresses, accounts and file paths taken out",
        "The identifier for this copy of Connect, which names nothing about you",
      ],
      cta: "Write the file",
      moreWord: "What it never holds",
      more: [
        "No key, token or password, from the keychain or anywhere else",
        "No file a harness read and no file it wrote",
        "No prompt, no reply and no message you or a harness wrote",
        "No connection account name and no address you have connected to",
      ],
    },
    {
      kind: "wait", title: "Writing",
      working: "Writing enclavis-connect-diagnostics.txt",
      done: "Saved to your Downloads folder.", cta: "Done",
      /* A file that would not write says so, and says that nothing half
         written was left behind. Nothing is ever reported as saved that was
         not. */
      snag: fails
        ? {
          say: "The file would not write",
          why: "Nothing was exported and no half written file was left behind.",
          tech: "Writing to ~/Downloads returned EACCES. The temporary file was removed.",
          fix: "Try it again",
        }
        : null,
    },
  ],
  end: done,
});
