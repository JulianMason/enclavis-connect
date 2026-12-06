import { count } from "../data/say";
import { RANGES, since, type UsageMood } from "../data/usage";
import type { Plan } from "../data/plans";
import type { World } from "../data/types";
import type { Flow } from "./types";
import { THIS_MAC } from "../data/platform";

/* ---------------- the two buttons on the usage page ---------------- */

/* An export is one file written from the same record the page is read from.
   It offers the whole log or a summary of it, because those are two different
   questions: one is for a spreadsheet, the other is for a person. */
export const exportFlow = (fails?: boolean, mood?: UsageMood): Flow => ({
  title: "Export usage",
  steps: [
    {
      id: "shape", kind: "pick", title: "What shape do you want it in?",
      options: [
        { name: "CSV", icon: "usage", note: "A table, for a spreadsheet" },
        { name: "JSON", icon: "usage", note: "Objects, for a program" },
      ],
    },
    {
      id: "span", kind: "pick", title: "How much of it?",
      options: RANGES.map((r) => ({
        name: r.label, icon: "usage",
        note: count(since(r.from, mood).length, "call"),
      })),
    },
    {
      id: "depth", kind: "pick", title: "How much detail?",
      options: [
        { name: "Every call", icon: "usage", note: "One line for each call, as the page reads it" },
        { name: "A summary", icon: "usage", note: "Totals by day, harness, model and connection" },
      ],
    },
    {
      kind: "wait", title: "Writing",
      working: (v) => `Writing ${v.span.note} to a ${v.shape.name} file`,
      done: "Saved to your Downloads folder.", cta: "Done",
      /* A file that would not write says so, says that nothing was left half
         written, and offers the one thing that can be done about it. Nothing
         is ever reported as saved that was not. */
      snag: fails
        ? {
          say: "The file would not write",
          why: "Nothing was exported and no half written file was left behind.",
          tech: "Writing to ~/Downloads returned ENOSPC. The temporary file was removed.",
          fix: "Try it again",
        }
        : null,
    },
  ],
  end: (world: World) => ({ world }),
});

/* Connect never holds the plan. It reads what the plan has left and sends
   you to the one place that can change it. */
export const planFlow = (plan: Plan): Flow => ({
  title: plan.name,
  steps: [
    {
      kind: "note", title: `Change ${plan.name}?`,
      lines: [
        "Connect cannot change a plan. Only the provider can",
        `This opens ${plan.from} in your browser, signed in as ${plan.seat || "you"}`,
        `Nothing on ${THIS_MAC} changes`,
      ],
      cta: "Open it",
    },
    { kind: "wait", title: "Opening", working: `Opening ${plan.from}`, done: "It is open in your browser.", cta: "Done" },
  ],
  end: (world: World) => ({ world }),
});
