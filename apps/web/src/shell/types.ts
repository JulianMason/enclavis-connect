/* The seam between the product and whatever is holding it.

   Enclavis Connect ships twice from one build: as a page in a browser, and as
   a desktop app in a Tauri window. Almost nothing differs. The handful of
   things that do differ live here and nowhere else, so the desktop build is a
   second file beside this one rather than a rewrite.

   Every call answers rather than throws. A host that cannot do a thing says
   so, and the caller decides what to show. A shell that threw would push
   host detection back into the product, which is the arrangement this seam
   exists to prevent. */

/** What the host could do with the request. `no` is a plain answer, not a
 *  fault: a browser tab genuinely cannot open a folder. */
export type Did = "done" | "no";

export interface Shell {
  /** Which build this is. Read it to change what you offer, never to change
   *  how you call: an offer the host refuses is worse than one never made. */
  readonly kind: "web" | "desktop";

  /** Send a link somewhere the person can read it. The desktop build must
   *  hand this to the operating system, or a sign-in page would open inside
   *  the app and trap them there. */
  open(url: string): Promise<Did>;

  /** Put text on the clipboard. */
  copy(text: string): Promise<Did>;

  /** Show a file or folder where it lives. A browser has no such idea, so the
   *  web build answers "no" and the caller keeps the path as plain text. */
  reveal(path: string): Promise<Did>;

  /** Close the app. A page cannot close itself, so the web build answers
   *  "no" and the lifecycle panel says what actually happened. */
  quit(): Promise<Did>;
}
