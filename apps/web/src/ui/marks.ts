/* Where the brand marks come from.

   The 2,361 marks the catalogue and the data files name weigh 11 MB. The
   build copies every named mark, and only those, into the bundle, because a
   row that loses its mark in the installed app and keeps it in development is
   a bug, and the app must not need a network to draw its own list.
   `loading="lazy"` still fetches only the rows on screen.

   The flat logos Connect carries for itself stay in the bundle as well. */

/* Set at build time and frozen into the bundle, because the desktop shell has
   no server to ask at runtime. `vite.config.ts` refuses to build without it. */
const BASE = (import.meta.env.VITE_MARKS_CDN ?? "/vendor/marks/").replace(/\/*$/, "/");

/** The address of one published brand mark. `file` is a bare name out of the
 *  fixtures, like `stripe.com.png`, never a path. */
export const markUrl = (file: string): string => BASE + encodeURIComponent(file);
