import type { Did, Shell } from "./types";

/* The browser build. Two of the four are real here, and two are honestly
   refused. Nothing in this file knows the product exists. */

export const webShell: Shell = {
  kind: "web",

  async open(url: string): Promise<Did> {
    /* `noopener` is not politeness. Without it the opened page can reach back
       through `window.opener` and drive this one. */
    const opened = window.open(url, "_blank", "noopener,noreferrer");
    return opened ? "done" : "no";
  },

  async copy(text: string): Promise<Did> {
    /* The clipboard needs a secure origin and a real gesture behind it. Both
       can be absent, so the refusal is caught rather than assumed away. */
    if (!navigator.clipboard) return "no";
    try {
      await navigator.clipboard.writeText(text);
      return "done";
    } catch {
      return "no";
    }
  },

  async reveal(): Promise<Did> {
    /* A page cannot show you a folder, and no amount of trying changes that. */
    return "no";
  },

  async quit(): Promise<Did> {
    /* `window.close()` only works on a window a script opened. Calling it on a
       tab the person opened does nothing and reports nothing, so the answer is
       given here instead of being discovered downstream. */
    return "no";
  },
};
