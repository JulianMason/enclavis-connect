/* Where the brand marks come from.

   The 2,322 marks the catalogue paints weigh 11 MB, which is more than the rest
   of the app put together, to draw circles the size of a fingernail. On the web
   that cost is nearly free, because `loading="lazy"` only fetches the dozen rows
   on screen. In a desktop bundle it is not free: every install carries all 11 MB
   whether or not anyone opens the catalogue. So the marks live off to one side
   and are fetched from wherever `VITE_MARKS_CDN` points.

   The flat logos Connect carries for itself are a different matter and stay in
   the bundle. They are 728K, they are painted on first frame, and an app whose
   own identity arrives over the network is an app that looks broken offline. */

/* Set at build time and frozen into the bundle, because the desktop shell has
   no server to ask at runtime. `vite.config.ts` refuses to build without it. */
const BASE = (import.meta.env.VITE_MARKS_CDN ?? "/vendor/marks/").replace(/\/*$/, "/");

/** The address of one published brand mark. `file` is a bare name out of the
 *  fixtures, like `stripe.com.png`, never a path. */
export const markUrl = (file: string): string => BASE + encodeURIComponent(file);
