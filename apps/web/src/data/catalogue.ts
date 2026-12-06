import { countActs, stockActs } from "./acts";
import { connHand } from "../flows/steps";
import type { Area } from "./types";
import type { FlowStep } from "../flows/types";
import { THIS_MAC } from "./platform";

/** One place an agent could be let out to. `kind` is how it speaks, which is
 *  the agent's business; the door you walk through is yours. */
export interface Service {
  name: string;
  logo?: string;
  icon?: string;
  kind: string;
  address: string | null;
  acts: Area[];
  sign?: boolean;
  own?: boolean;
  open?: boolean;
  also?: string;
  aisle?: string;
  note?: string;
  /** Connect's own door for it stands in front of the one the registry publishes. */
  preset?: boolean;
}

/* You cannot connect what you cannot find, and a list of every service is a
   list nobody reads. So the catalogue is typed at, not scrolled, and each
   entry already knows how that service lets you in: some hand you to your
   browser, some want a token, and some are already running on this Mac.
   You should never have to know which. */

export const service = (
  name: string,
  logo: string | null,
  kind: string,
  address: string | null,
  things: Array<[string, string]>,
  more: Partial<Service> = {},
): Service => ({
  name, logo: logo ?? undefined, icon: logo ? undefined : "connections",
  kind, address, acts: stockActs(things), ...more,
});

const google = (api: string, version: string): string => `https://www.googleapis.com/discovery/v1/apis/${api}/${version}/rest`;

export const CATALOGUE: Service[] = [
  /* Google publishes each API as a Discovery document, and Connect signs in to
     it with the owner's own Google app. One saved app serves them all. */
  service("Gmail", "gmail.svg", "Google Discovery", google("gmail", "v1"),
    [["Messages", "a message"], ["Drafts", "a draft"], ["Labels", "a label"]],
    { sign: true, preset: true, also: "google mail email" }),
  service("Google Calendar", "googlecalendar.svg", "Google Discovery", google("calendar", "v3"),
    [["Events", "an event"], ["Calendars", "a calendar"]], { sign: true, preset: true, also: "meetings diary" }),
  service("Google Sheets", "googlesheets.svg", "Google Discovery", google("sheets", "v4"),
    [["Spreadsheets", "a spreadsheet"], ["Rows", "a row"]], { sign: true, preset: true, also: "spreadsheet" }),
  service("Google Drive", "googledrive.svg", "Google Discovery", google("drive", "v3"),
    [["Files", "a file"], ["Sharing", "a share"]], { sign: true, preset: true }),
  service("Google Docs", null, "Google Discovery", google("docs", "v1"),
    [["Documents", "a document"]], { sign: true, preset: true }),
  service("Google Slides", null, "Google Discovery", google("slides", "v1"),
    [["Presentations", "a presentation"]], { sign: true, preset: true }),
  service("Google Forms", null, "Google Discovery", google("forms", "v1"),
    [["Forms", "a form"], ["Responses", "a response"]], { sign: true, preset: true }),
  service("Google Tasks", null, "Google Discovery", google("tasks", "v1"),
    [["Task lists", "a task list"], ["Tasks", "a task"]], { sign: true, preset: true }),
  service("Google Contacts", null, "Google Discovery", google("people", "v1"),
    [["Contacts", "a contact"]], { sign: true, preset: true, also: "people" }),
  service("Slack", "slack.svg", "MCP over HTTP", "https://mcp.slack.com/mcp",
    [["Messages", "a message"], ["Channels", "a channel"]], { sign: true, preset: true }),
  service("Notion", "notion.svg", "MCP over HTTP", "https://mcp.notion.com/sse",
    [["Pages", "a page"], ["Databases", "a database"]], { sign: true }),
  service("Linear", "linear.svg", "GraphQL", "https://api.linear.app/graphql",
    [["Issues", "an issue"], ["Projects", "a project"]], { sign: true }),
  service("GitHub", "github.svg", "MCP over HTTP", "https://api.githubcopilot.com/mcp",
    [["Repositories", "a repository"], ["Issues", "an issue"], ["Pull requests", "a pull request"]],
    { sign: true, also: "git repository" }),
  service("Jira", "jira.svg", "MCP over HTTP", "https://mcp.atlassian.com/v1/mcp/authv2",
    [["Issues", "an issue"], ["Projects", "a project"]], { sign: true, also: "atlassian" }),
  service("Confluence", "confluence.svg", "OpenAPI 3.0", null,
    [["Pages", "a page"], ["Spaces", "a space"]],
    { sign: true, also: "atlassian wiki", aisle: "Files and documents" }),
  service("Sentry", "sentry.svg", "OpenAPI 3.1", "https://sentry.io/api/0",
    [["Issues", "an issue"], ["Events", "an event"]], { sign: true, also: "errors crash" }),
  service("Stripe", "stripe.svg", "OpenAPI 3.1", "https://api.stripe.com",
    [["Customers", "a customer"], ["Charges", "a charge"], ["Invoices", "an invoice"],
      ["Subscriptions", "a subscription"], ["Refunds", "a refund"]], { also: "payments billing" }),
  service("Shopify", "shopify.svg", "GraphQL", null,
    [["Orders", "an order"], ["Products", "a product"], ["Customers", "a customer"]], { also: "shop store" }),
  service("HubSpot", "hubspot.svg", "MCP over HTTP", null,
    [["Contacts", "a contact"], ["Deals", "a deal"], ["Companies", "a company"]], { sign: true, also: "crm" }),
  service("Salesforce", "salesforce.svg", "GraphQL", null,
    [["Leads", "a lead"], ["Opportunities", "an opportunity"], ["Contacts", "a contact"]],
    { sign: true, also: "crm" }),
  service("Asana", "asana.svg", "MCP over HTTP", "https://mcp.asana.com/sse",
    [["Tasks", "a task"], ["Projects", "a project"], ["Teams", "a team"]], { sign: true }),
  service("Figma", "figma.svg", "MCP over HTTP", "https://mcp.figma.com",
    [["Files", "a file"], ["Comments", "a comment"]], { sign: true, also: "design" }),
  service("Airtable", "airtable.svg", "MCP over HTTP", null,
    [["Bases", "a base"], ["Records", "a record"]], { sign: true }),
  service("Intercom", "intercom.svg", "MCP over HTTP", "https://mcp.intercom.com",
    [["Conversations", "a conversation"], ["Contacts", "a contact"]], { sign: true, also: "support chat" }),
  service("Zendesk", "zendesk.svg", "OpenAPI 3.0", "https://developer.zendesk.com/zendesk/oas.yaml",
    [["Tickets", "a ticket"], ["People", "a person"]], { also: "support helpdesk" }),
  service("Discord", "discord.svg", "OpenAPI 3.0", null,
    [["Messages", "a message"], ["Channels", "a channel"]], { sign: true }),
  service("Vercel", "vercel.svg", "OpenAPI 3.1", "https://api.vercel.com",
    [["Deployments", "a deployment"], ["Projects", "a project"], ["Domains", "a domain"]],
    { also: "hosting deploy" }),
  service("Cloudflare", "cloudflare.svg", "MCP over HTTP", "https://mcp.cloudflare.com",
    [["Zones", "a zone"], ["Records", "a record"], ["Workers", "a worker"]], { sign: true, also: "dns cdn" }),
  service("Snowflake", "snowflake.svg", "OpenAPI 3.0", null,
    [["Tables", "a table"], ["Warehouses", "a warehouse"]], { also: "warehouse sql" }),
  service("Twilio", "twilio.svg", "OpenAPI 3.0", "https://api.twilio.com",
    [["Messages", "a message"], ["Calls", "a call"]], { also: "sms phone" }),
  service("Grafana", "grafana.svg", "OpenAPI 3.0", null,
    [["Dashboards", "a dashboard"], ["Alerts", "an alert"]], { also: "metrics monitoring" }),
];

/* The kinds behind the last door. A person adding Gmail is not thinking "MCP
   over HTTP", so these four words never stand in the catalogue where they
   would have to be read past. They are named once, on the other side of one
   row, by someone who came looking for exactly this. */
export const KINDS: Service[] = [
  service("An MCP server", null, "MCP over HTTP", null,
    [["Records", "a record"], ["Collections", "a collection"]], { open: true, note: "Address and token" }),
  service("An OpenAPI service", null, "OpenAPI 3.1", null,
    [["Records", "a record"], ["Collections", "a collection"]], { open: true, note: "Address and token" }),
  service("A GraphQL API", null, "GraphQL", null,
    [["Queries", "a query"], ["Mutations", "a mutation"]], { open: true, note: "Address and token" }),
  service("A command line tool", null, "Command line", null,
    [["Records", "a record"], ["Collections", "a collection"]], { own: true, note: `A command on ${THIS_MAC}` }),
  service("A Google service", null, "Google Discovery", "https://www.googleapis.com/discovery/v1",
    [["Files", "a file"], ["People", "a person"]], { sign: true, note: "Sign in, no address" }),
];

/* One row, at the foot of every catalogue, in the words of the person who
   needs it: I have the thing, it is not on your list, let me in. */
export const MANUAL = {
  name: "Add it manually", icon: "connections", manual: true,
  note: "An address, a command, or a Google account",
};

/* What a hand-added door still has to be asked. A command line tool has no
   address and no token; everything else has both, and neither can be looked
   up. A Google service is only ever a sign in. */
export const doorIn = (k: Service): FlowStep[] => {
  if (k.open || k.own) {
    const asked: FlowStep[] = [
      { id: "address", kind: "field", title: k.own ? "Which command runs it?" : "What is the address?",
        label: k.own ? "Command" : "Address", placeholder: k.own ? "gh" : "https://", cta: "Next" },
      ...(k.own ? [] : [{ id: "key", kind: "field", title: "Paste the key", label: "Key", secret: true, cta: "Check it" } as FlowStep]),
    ];
    return asked;
  }
  return [connHand({ ...k, name: k.name.replace(/^A /, "") }, countActs(k.acts))];
};
