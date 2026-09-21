import type { Act, Area, Limit, Rule, Thing } from "./types";

/* A connection is not one thing an agent reaches for. It is a list of separate
   acts, and they are not alike: reading an issue and deleting a branch differ
   by everything that matters. So the rule is held on the act itself, and a
   connection is a place you can open rather than a number on a line.

   The rule is read off the act when the connection arrives. Anything that only
   looks runs on its own. Anything that writes, sends or destroys stops and
   asks you first. Blocked is never guessed: it is a thing you say. */

export const RUNS: Rule = "Runs";
export const ASKS: Rule = "Asks you first";
export const SHUT: Rule = "Blocked";
export const RULES: Rule[] = [RUNS, ASKS, SHUT];

const LOOKS = /^(Read|List|Search|Watch|Count|Download|Export|Explain|Preview)\b/;

export const ruleFor = (act: string): Rule => (LOOKS.test(act) ? RUNS : ASKS);

/** An area is a name and its acts. */
export const area = (name: string, acts: string[]): Area => ({
  name,
  acts: acts.map((a) => ({ name: a, rule: ruleFor(a) })),
});

/** What an area says with its acts folded away. One word when they all agree,
 *  and the count of each when they do not, because "Mixed" on seven rows tells
 *  you nothing you did not already fear. */
export const areaWord = (a: Area): string => {
  const first = a.acts[0]?.rule;
  if (first && a.acts.every((x) => x.rule === first)) return first;
  const n = (rule: Rule) => a.acts.filter((x) => x.rule === rule).length;
  return [
    n(RUNS) ? `${n(RUNS)} run` : null,
    n(ASKS) ? `${n(ASKS)} ask` : null,
    n(SHUT) ? `${n(SHUT)} blocked` : null,
  ].filter(Boolean).join(", ");
};

/* ---------------- what the service itself insists on ---------------- */

/* Connect is allowed to be stricter than the provider and is never allowed to
   be looser. A screen promising that sending runs on its own, over a service
   that asks anyway, is Connect making a promise on somebody else's behalf and
   being found out at the one moment it mattered. So the provider's own floor
   is held here, and every rule a person sets is raised to meet it. */
const FLOORS: Record<string, RegExp> = {
  "Gmail": /^(Send|Reply|Delete)\b/,
  "Google Drive": /^(Delete|Remove)\b/,
  "Slack": /^Post\b/,
  "GitHub": /^(Delete|Force push|Merge|Remove)\b/,
};

/** The least this act can be set to, whatever the page says. */
export const floorFor = (service: string, act: string): Rule =>
  (FLOORS[service]?.test(act) ? ASKS : RUNS);

/** Why it cannot go lower, in the words of the service that decided it. */
export const floorNote = (service: string, act: string): string | null =>
  (floorFor(service, act) === RUNS
    ? null
    : `${service} asks you first for this, so Connect cannot let it run on its own.`);

/* Runs is the weakest answer and Blocked the strongest, so combining layers is
   picking the strongest one rather than the last one written. */
const HARD: Record<Rule, number> = { "Runs": 0, "Asks you first": 1, "Blocked": 2 };

export const strictest = (...rules: Rule[]): Rule =>
  rules.reduce((a, b) => (HARD[b] > HARD[a] ? b : a), RUNS);

/** The rules still on offer once the floor has taken its share. */
export const rulesAt = (floor: Rule): Rule[] => RULES.filter((r) => HARD[r] >= HARD[floor]);

/* Anything that destroys keeps asking even where changes are allowed, because
   "allow changes" is somebody saying yes to writing, not yes to losing. */
const HARM = /^(Delete|Remove|Force push|Drop|Purge|Archive)\b/;

/** What one limit alone says about one act. */
export const limitRule = (limit: Limit, act: string): Rule => {
  if (LOOKS.test(act)) return RUNS;
  if (limit === "read") return SHUT;
  if (limit === "ask") return ASKS;
  return HARM.test(act) ? ASKS : RUNS;
};

/** The one answer, from every layer at once: how far this agent may go, what
 *  the connection says about this act, and what the service insists on. */
export const standFor = (service: string, limit: Limit, act: Act): Rule =>
  strictest(limitRule(limit, act.name), act.rule, floorFor(service, act.name));

export const actsIn = (thing: Thing): Area[] => thing.acts ?? [];
export const countActs = (acts: Area[]): number => acts.reduce((n, a) => n + a.acts.length, 0);

/** The line that stands where the count used to. It says the size of the thing
 *  and how much of it stops for you, because those are the two facts you want
 *  before you open anything. */
export const actLine = (acts: Area[]): string => {
  const flat: Act[] = acts.flatMap((a) => a.acts);
  const ask = flat.filter((x) => x.rule === ASKS).length;
  const shut = flat.filter((x) => x.rule === SHUT).length;
  const said = [ask ? `${ask} ask you first` : null, shut ? `${shut} blocked` : null].filter(Boolean);
  return `${flat.length} · ${said.length ? said.join(", ") : "all run on their own"}`;
};

/** A service in the catalogue has no list yet, so it carries the things it
 *  holds and the acts are read off those: three that look, three that change.
 *  It is a guess, and the real list replaces it the moment you connect. */
export const stockActs = (things: Array<[string, string]>): Area[] =>
  things.map(([name, one]) => {
    const many = name.toLowerCase();
    return area(name, [
      `Read ${one}`, `List ${many}`, `Search ${many}`,
      `Create ${one}`, `Update ${one}`, `Delete ${one}`,
    ]);
  });

/* A spec is not read until you connect, so what a service holds is a guess
   until then. The guess is taken from the words the service uses about itself,
   which is closer than calling everything a record, and the real list replaces
   it the moment the check comes back. */
const SHAPES: Array<[RegExp, Array<[string, string]>]> = [
  [/e-?mail|inbox|smtp|newsletter/, [["Messages", "a message"], ["Drafts", "a draft"]]],
  [/calendar|meeting|scheduling|appointment/, [["Events", "an event"], ["Calendars", "a calendar"]]],
  [/chat|messaging|sms|whatsapp|voice call/, [["Messages", "a message"], ["Channels", "a channel"]]],
  [/ticket|helpdesk|help desk|incident|issue track/, [["Issues", "an issue"], ["Comments", "a comment"]]],
  [/payment|invoice|billing|checkout|subscription|payout/, [["Payments", "a payment"], ["Customers", "a customer"]]],
  [/order|shop|store|commerce|inventory|cart/, [["Orders", "an order"], ["Products", "a product"]]],
  [/crm|lead|deal|prospect|sales pipeline/, [["Contacts", "a contact"], ["Deals", "a deal"]]],
  [/repositor|commit|pull request|version control|source code/, [["Repositories", "a repository"], ["Commits", "a commit"]]],
  [/deploy|hosting|kubernetes|cluster|container|infrastructure|serverless/, [["Deployments", "a deployment"], ["Projects", "a project"]]],
  [/database|sql|warehouse|dataset|analytics|metrics/, [["Tables", "a table"], ["Queries", "a query"]]],
  [/monitor|observab|alerting|uptime|dashboard/, [["Dashboards", "a dashboard"], ["Alerts", "an alert"]]],
  [/video|image|photo|media|design|render/, [["Assets", "an asset"], ["Projects", "a project"]]],
  [/article|blog|cms|content management|publish/, [["Pages", "a page"], ["Posts", "a post"]]],
  [/file|document|drive|storage|folder|pdf|spreadsheet/, [["Files", "a file"], ["Folders", "a folder"]]],
  [/task|project management|kanban|workflow|sprint/, [["Tasks", "a task"], ["Projects", "a project"]]],
  [/identity|sso|single sign|authentication|directory/, [["People", "a person"], ["Roles", "a role"]]],
  [/model|prompt|inference|embedding|llm/, [["Models", "a model"], ["Runs", "a run"]]],
];

export const shapeOf = (words: string): Area[] => {
  const hit = SHAPES.find(([look]) => look.test(words));
  return stockActs(hit ? hit[1] : [["Records", "a record"], ["Collections", "a collection"]]);
};
