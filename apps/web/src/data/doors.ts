import type { Service } from "./catalogue";
import { THIS_MAC } from "./platform";

/** The three doors. Which protocol carries the words is the agent's business;
 *  which door you walk through is yours, and it is the only half anyone is
 *  ever shown. "OpenAPI" tells a person nothing. "Sign in with Gmail" tells
 *  them exactly what is about to happen. */
export type Door = "own" | "sign" | "key";

export interface Speak { word: string; kind: string; sign?: boolean; token?: boolean; own?: boolean }
export interface Way extends Speak { held: number }

/** Anything the door questions can be asked about: a registry row, a
 *  catalogue entry, or one of the hand-added kinds. */
export interface Placeish { name: string; counts?: number[]; known?: Service | undefined; sign?: boolean; own?: boolean }

/* integrations.sh does not carry services, it carries specs: 5,842 of them
   across 2,813 places. A service that publishes an MCP server and an OpenAPI
   spec is two connections wearing one name, so naming the service is only half
   the question. These are the four answers to the other half, in the order the
   registry counts them, and each one decides how you get in. */

export const SPEAKS: Speak[] = [
  { word: "MCP", kind: "MCP over HTTP", sign: true },
  { word: "API", kind: "OpenAPI", token: true },
  { word: "GraphQL", kind: "GraphQL", token: true },
  { word: "Command line", kind: "Command line", own: true },
];

export const waysOf = (counts: number[]): Way[] =>
  SPEAKS.map((s, i) => ({ ...s, held: counts[i] ?? 0 })).filter((s) => s.held > 0);

/* How you prove who you are is not the same question as how the agent talks,
   and a spec answers it: an OpenAPI file names its security scheme, so a plain
   API behind Google's sign in says so in writing. The index Connect reads has
   no such field, so until the spec itself is fetched these are the houses
   known to hand you to your browser. Every MCP server does by the shape of the
   protocol, and nothing on this Mac signs in to anything. */
const HOUSES = [
  "Google", "Microsoft", "Apple", "Amazon", "Meta", "Atlassian", "Salesforce",
  "Slack", "Notion", "GitHub", "GitLab", "Dropbox", "Box", "Zoom", "Shopify",
  "Xero", "Intuit", "Adobe", "Canva", "Figma", "Linear", "Asana", "Monday",
  "ClickUp", "Airtable", "Miro", "Calendly", "HubSpot", "Zendesk", "Intercom",
  "Mailchimp", "Klaviyo", "Discord", "Reddit", "LinkedIn", "Spotify", "Twitch",
  "PayPal", "Squareup", "Docusign", "Webflow", "Wix", "WordPress", "Zapier",
  "Trello", "Basecamp", "Todoist", "Evernote", "Okta", "Auth0", "Workday",
  "Gusto", "Uber", "Instacart", "Yahoo", "Snapchat", "Pinterest", "TikTok",
];
const SIGNED = new Set(HOUSES.map((h) => h.toLowerCase()));
export const inHouse = (w: Placeish): boolean =>
  !!(w.known && w.known.sign) ||
  SIGNED.has(String(w.name).toLowerCase()) ||
  SIGNED.has(String(w.name).split(" ")[0]!.toLowerCase());

export const signsIn = (w: Placeish, way: Way): boolean => !way.own && (way.sign || inHouse(w));

/* Four ways of speaking, three doors. Which protocol carries the words is the
   agent's business; which door you walk through is yours, and it is the only
   half anyone is ever shown. "OpenAPI" tells a person nothing. "Sign in with
   Gmail" tells them exactly what is about to happen. */
export const doorOf = (w: Placeish, way: Way): Door => (way.own ? "own" : signsIn(w, way) ? "sign" : "key");

export const doorWord = (w: Placeish, door: Door): string =>
  door === "own" ? `Run ${w.name} on ${THIS_MAC}`
    : door === "sign" ? `Sign in with ${w.name}`
      : `Paste a key from ${w.name}`;

export const doorNote = (w: Placeish, door: Door): string =>
  door === "own" ? "It runs here, as you, with nothing to sign in to"
    : door === "sign" ? `${w.name} opens in your browser and you say yes`
      : `You make the key in ${w.name}, then paste it here`;

export const doorShort = (door: Door): string =>
  door === "own" ? `Runs on ${THIS_MAC}` : door === "sign" ? "Sign in" : "Paste a key";

/* The ways a service speaks, folded to the doors they open. Gmail speaks two
   ways and both of them are the same Google sign in, so Gmail is never asked a
   question with one answer. The first way of a door stands for it, because
   SPEAKS is ordered by how much a way can do. */
export const doorsOf = (w: Placeish): Array<{ door: Door; way: Way; held: number }> => {
  const out: Array<{ door: Door; way: Way; held: number }> = [];
  waysOf(w.counts ?? []).forEach((way) => {
    const door = doorOf(w, way);
    const had = out.find((d) => d.door === door);
    if (had) had.held += way.held;
    else out.push({ door, way, held: way.held });
  });
  return out;
};
