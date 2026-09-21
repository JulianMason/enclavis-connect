import { countActs, stockActs } from "./acts";
import { connHand } from "../flows/steps";
import type { Area } from "./types";
import type { FlowStep } from "../flows/types";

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

export const CATALOGUE: Service[] = [
  service("Gmail", "gmail.svg", "MCP over HTTP", "https://gmail.mcp.google.com",
    [["Messages", "a message"], ["Drafts", "a draft"], ["Labels", "a label"]],
    { sign: true, also: "google mail email" }),
  service("Google Calendar", "googlecalendar.svg", "MCP over HTTP", "https://calendar.mcp.google.com",
    [["Events", "an event"], ["Calendars", "a calendar"]], { sign: true, also: "meetings diary" }),
  service("Google Sheets", "googlesheets.svg", "MCP over HTTP", "https://sheets.mcp.google.com",
    [["Spreadsheets", "a spreadsheet"], ["Rows", "a row"]], { sign: true, also: "spreadsheet" }),
  service("Google Drive", "googledrive.svg", "MCP over HTTP", "https://drive.mcp.google.com",
    [["Files", "a file"], ["Sharing", "a share"]], { sign: true }),
  service("Slack", "slack.svg", "MCP over HTTP", "https://slack.com/api/mcp",
    [["Messages", "a message"], ["Channels", "a channel"]], { sign: true }),
  service("Notion", "notion.svg", "MCP over HTTP", "https://mcp.notion.com/sse",
    [["Pages", "a page"], ["Databases", "a database"]], { sign: true }),
  service("Linear", "linear.svg", "OpenAPI 3.1", "https://api.linear.app/graphql",
    [["Issues", "an issue"], ["Projects", "a project"]], { sign: true }),
  service("GitHub", "github.svg", "MCP over HTTP", "https://api.githubcopilot.com/mcp",
    [["Repositories", "a repository"], ["Issues", "an issue"], ["Pull requests", "a pull request"]],
    { sign: true, also: "git repository" }),
  service("Jira", "jira.svg", "OpenAPI 3.0", "https://your-team.atlassian.net",
    [["Issues", "an issue"], ["Projects", "a project"]], { sign: true, also: "atlassian" }),
  service("Confluence", "confluence.svg", "OpenAPI 3.0", "https://your-team.atlassian.net/wiki",
    [["Pages", "a page"], ["Spaces", "a space"]],
    { sign: true, also: "atlassian wiki", aisle: "Files and documents" }),
  service("Sentry", "sentry.svg", "OpenAPI 3.1", "https://sentry.io/api/0",
    [["Issues", "an issue"], ["Events", "an event"]], { sign: true, also: "errors crash" }),
  service("Stripe", "stripe.svg", "OpenAPI 3.1", "https://api.stripe.com",
    [["Customers", "a customer"], ["Charges", "a charge"], ["Invoices", "an invoice"],
      ["Subscriptions", "a subscription"], ["Refunds", "a refund"]], { also: "payments billing" }),
  service("Shopify", "shopify.svg", "OpenAPI 3.0", "https://your-shop.myshopify.com/admin",
    [["Orders", "an order"], ["Products", "a product"], ["Customers", "a customer"]], { also: "shop store" }),
  service("HubSpot", "hubspot.svg", "OpenAPI 3.1", "https://api.hubapi.com",
    [["Contacts", "a contact"], ["Deals", "a deal"], ["Companies", "a company"]], { sign: true, also: "crm" }),
  service("Salesforce", "salesforce.svg", "OpenAPI 3.0", "https://your-org.my.salesforce.com",
    [["Leads", "a lead"], ["Opportunities", "an opportunity"], ["Contacts", "a contact"]],
    { sign: true, also: "crm" }),
  service("Asana", "asana.svg", "MCP over HTTP", "https://mcp.asana.com/sse",
    [["Tasks", "a task"], ["Projects", "a project"], ["Teams", "a team"]], { sign: true }),
  service("Figma", "figma.svg", "MCP over HTTP", "https://mcp.figma.com",
    [["Files", "a file"], ["Comments", "a comment"]], { sign: true, also: "design" }),
  service("Airtable", "airtable.svg", "OpenAPI 3.1", "https://api.airtable.com/v0",
    [["Bases", "a base"], ["Records", "a record"]], { sign: true }),
  service("Intercom", "intercom.svg", "MCP over HTTP", "https://mcp.intercom.com",
    [["Conversations", "a conversation"], ["Contacts", "a contact"]], { sign: true, also: "support chat" }),
  service("Zendesk", "zendesk.svg", "OpenAPI 3.0", "https://your-team.zendesk.com/api/v2",
    [["Tickets", "a ticket"], ["People", "a person"]], { also: "support helpdesk" }),
  service("Discord", "discord.svg", "MCP over HTTP", "https://mcp.discord.com",
    [["Messages", "a message"], ["Channels", "a channel"]], { sign: true }),
  service("Vercel", "vercel.svg", "OpenAPI 3.1", "https://api.vercel.com",
    [["Deployments", "a deployment"], ["Projects", "a project"], ["Domains", "a domain"]],
    { also: "hosting deploy" }),
  service("Cloudflare", "cloudflare.svg", "MCP over HTTP", "https://mcp.cloudflare.com",
    [["Zones", "a zone"], ["Records", "a record"], ["Workers", "a worker"]], { sign: true, also: "dns cdn" }),
  service("Snowflake", "snowflake.svg", "OpenAPI 3.0", "https://your-org.snowflakecomputing.com",
    [["Tables", "a table"], ["Warehouses", "a warehouse"]], { also: "warehouse sql" }),
  service("Twilio", "twilio.svg", "OpenAPI 3.0", "https://api.twilio.com",
    [["Messages", "a message"], ["Calls", "a call"]], { also: "sms phone" }),
  service("Grafana", "grafana.svg", "MCP over HTTP", "https://mcp.grafana.com",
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
    [["Records", "a record"], ["Collections", "a collection"]], { own: true, note: "A command on this Mac" }),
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
