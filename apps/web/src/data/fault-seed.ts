import { aConnection, scopesFor } from "./links";
import type { Thing } from "./types";

/* One connection per kind of wrong, because a recovery screen nobody can reach
 * is a recovery screen nobody has read.
 *
 * These sit apart from the rest of the seed on purpose. The list above them is
 * the ordinary week: things that work, one that is half set up, one running
 * here already. These are the week that goes badly, and each is here to be
 * opened, so that the repair behind it is a thing somebody walked rather than
 * a thing somebody wrote. */

export const FAULT_LINKS: Thing[] = [
  /* The pass ran out. The plainest of them, and the only one signing in again
     actually mends. */
  aConnection({
    service: "Zoom", state: "Needs attention", logo: "zoom.svg",
    address: "https://mcp.zoom.us",
    link: {
      by: "sign", checked: "6 days ago", fault: "expired",
      signed: { mail: "jay@enclavis.ai", house: "Zoom", name: "Jay Bason", from: "Zoom, on the profile call right after you signed in" },
      scopes: scopesFor("Zoom"), found: 11,
    },
  }),

  /* The secret is somewhere else and Connect only ever held the address of it.
     Nothing here can be repaired by signing in. */
  aConnection({
    service: "Stripe", state: "Needs attention", logo: "stripe.svg",
    address: "op://Private/Stripe/credential",
    link: { by: "key", checked: "yesterday, 09:12", fault: "vault", scopes: scopesFor("Stripe"), found: 14 },
  }),

  /* Runs on this Mac, and an upgrade moved it. */
  aConnection({
    service: "Docker", state: "Needs attention", logo: "docker.svg",
    address: "/opt/homebrew/bin/docker-mcp",
    link: { by: "own", checked: "2 days ago", fault: "command", found: 8 },
  }),

  /* The browser never came back, so there is no pass and nothing half
     written. Setup required rather than Needs attention: nothing stopped
     working, because nothing ever started. */
  aConnection({
    service: "Figma", state: "Setup required", logo: "figma.svg",
    address: "https://mcp.figma.com",
    link: { by: "sign", fault: "callback", scopes: scopesFor("Figma") },
  }),

  /* Connect asked the helper on this Mac and heard nothing back. The state is
     unknown, and unknown is said rather than rounded to failed. */
  aConnection({
    service: "Asana", state: "Needs attention", logo: "asana.svg",
    address: "https://mcp.asana.com/sse",
    link: {
      by: "sign", place: "Enclavis", checked: "an hour ago", fault: "daemon",
      signed: { mail: "jay@enclavis.ai", house: "Asana", name: "Jay Bason", from: "Asana, on the profile call right after you signed in" },
      scopes: scopesFor("Asana"), found: 9,
    },
  }),

  /* The key works and the list of actions will not read, which is the case
     the Ready rule exists for. */
  aConnection({
    service: "Vercel", state: "Setup required", logo: "vercel.svg",
    address: "https://mcp.vercel.com",
    link: { by: "key", checked: "20 minutes ago", fault: "schema", scopes: scopesFor("Vercel"), found: 0 },
  }),

  /* Two tabs finished the same sign in. One pass is held, nothing is broken,
     and the row says Ready because it is. */
  aConnection({
    service: "Airtable", state: "Ready", logo: "airtable.svg",
    address: "https://mcp.airtable.com",
    link: {
      by: "sign", checked: "12 minutes ago", fault: "twice",
      signed: { mail: "jay@enclavis.ai", house: "Airtable", name: "Jay Bason", from: "Airtable, on the profile call right after you signed in" },
      scopes: scopesFor("Airtable"), found: 7,
    },
  }),
];
