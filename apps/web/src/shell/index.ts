import { webShell } from "./web";
import type { Shell } from "./types";

/* The one place the host is chosen. The desktop build adds `desktop.ts` beside
   `web.ts` and changes this line; nothing else in the product moves.

   The product imports `shell` from here and never from a build file, so no
   component can quietly acquire a host. */
export const shell: Shell = webShell;

export type { Did, Shell } from "./types";
