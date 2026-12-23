/*
 * The member's Gmail, Calendar and Drive, as the Enclavis team cloud's assistant tools: the same eight names,
 * descriptions, input schemas and answers, served by Connect on an account the cloud offered this Mac. Each call
 * carries only the token the cloud leased for it (credentials/cloud-lease.ts), and only under the offer's apiBases.
 * The cloud's own copy of these tools is the fallback for when no computer is on. No model call happens here.
 */
import type { CloudOffer } from "../credentials/cloud-lease.js";
import { cloudAddressRefusal, cloudHeaders, cloudService } from "../credentials/cloud-lease.js";
import type { ProtocolAdapterInvocationResultV1 } from "../../connections/hosted-provider-effect.js";
import type { McpToolDescriptor } from "../upstream/mcp-client.js";
import { mayCarryCredential, OutboundTransportError, sendOutbound } from "../upstream/http-request.js";
import { addressRefusal, serverRoute } from "./server-route.js";

type Group = "mail" | "calendar" | "drive";
type Method = "GET" | "POST";
type Input = Readonly<Record<string, unknown>>;
type Json = Record<string, unknown>;
interface Recipe { readonly schema: "EnclavisGoogleToolRecipeV1"; readonly operationKey: string; readonly method: Method; readonly endpoint: string; readonly path: string; readonly cloud: string }

const TEXT_MAX = 20_000;
const LIST_MAX = 15;
const names: Record<Group, string> = { mail: "Gmail", calendar: "Google Calendar", drive: "Google Drive" };
// The Nango keys whose token reaches each group's API.
const groupsOf: Record<string, readonly Group[]> = { google: ["mail"], "google-mail": ["mail"], "google-calendar": ["calendar"], "google-drive": ["drive"] };

const line = (maxLength: number, minLength?: number) => ({ type: "string", maxLength, ...(minLength === undefined ? {} : { minLength }), pattern: "^[^\\r\\n]*$" });
const id = { type: "string", minLength: 1, maxLength: 200 };
const when = { type: "string", maxLength: 40 };
const orNull = (schema: Json) => ({ anyOf: [schema, { type: "null" }] });
const object = (properties: Json, required: readonly string[]) => JSON.stringify({ type: "object", properties, required, additionalProperties: true });

const tools: readonly { readonly key: string; readonly group: Group; readonly method: Method; readonly path: string; readonly description: string; readonly schema: string }[] = [
  { key: "mail_search", group: "mail", method: "GET", path: "/gmail/v1/users/me/threads", description: "Search the member's Gmail with Gmail search words, such as is:unread or from:ana. Empty query lists the inbox. Use mail_read to read one thread.", schema: object({ query: { type: "string", maxLength: 300 } }, ["query"]) },
  { key: "mail_read", group: "mail", method: "GET", path: "/gmail/v1/users/me/threads", description: "Read every message in one Gmail thread.", schema: object({ threadId: id }, ["threadId"]) },
  { key: "mail_send", group: "mail", method: "POST", path: "/gmail/v1/users/me/messages/send", description: "Send a mail from the member's Gmail. Give threadId to reply in that thread; the subject then follows the thread. to and cc are addresses separated by commas.", schema: object({ threadId: orNull(id), to: line(1000, 3), cc: orNull(line(1000)), subject: orNull(line(300)), body: { type: "string", minLength: 1, maxLength: 20_000 } }, ["to", "body"]) },
  { key: "mail_archive", group: "mail", method: "POST", path: "/gmail/v1/users/me/threads", description: "Take a Gmail thread out of the inbox and mark it read. It stays in All Mail.", schema: object({ threadId: id }, ["threadId"]) },
  { key: "calendar_events", group: "calendar", method: "GET", path: "/calendar/v3/calendars/primary/events", description: "List the member's Google Calendar events between two times (RFC 3339, such as 2026-12-21T00:00:00Z).", schema: object({ from: when, to: when }, ["from", "to"]) },
  { key: "calendar_add", group: "calendar", method: "POST", path: "/calendar/v3/calendars/primary/events", description: "Add an event to the member's Google Calendar and invite the attendees. start and end are RFC 3339 times with an offset.", schema: object({ title: line(300, 1), start: when, end: when, attendees: { type: "array", items: line(320), maxItems: 50 }, description: orNull({ type: "string", maxLength: 8000 }) }, ["title", "start", "end", "attendees"]) },
  { key: "drive_search", group: "drive", method: "GET", path: "/drive/v3/files", description: "Search the member's Google Drive by words in the files. Empty query lists the newest files. Use drive_read to read one.", schema: object({ query: { type: "string", maxLength: 200 } }, ["query"]) },
  { key: "drive_read", group: "drive", method: "GET", path: "/drive/v3/files", description: "Read the text of one Google Drive file. Docs and Slides come as text, Sheets as CSV.", schema: object({ fileId: id }, ["fileId"]) },
];

/** The assistant tools an offered Google account has, called on its first apiBase. Sheets and Docs keys have none: their token reaches no Drive. */
export const googleToolsFor = (offer: CloudOffer): McpToolDescriptor[] => {
  const endpoint = offer.apiBases[0]!.replace(/\/+$/, "");
  return tools.filter((tool) => groupsOf[offer.service]?.includes(tool.group)).map((tool) => ({ operationKey: tool.key, label: tool.key, description: tool.description, inputSchema: tool.schema,
    deliveryRecipe: JSON.stringify({ schema: "EnclavisGoogleToolRecipeV1", operationKey: tool.key, method: tool.method, endpoint, path: tool.path, cloud: offer.connectionId } satisfies Recipe) }));
};

const recipeOf = (value: string | undefined, operationKey: string): Recipe | undefined => {
  try {
    const read = JSON.parse(value ?? "null") as Partial<Recipe> | null;
    const tool = tools.find((each) => each.key === operationKey);
    if (read?.schema !== "EnclavisGoogleToolRecipeV1" || tool === undefined || read.operationKey !== operationKey || read.method !== tool.method || typeof read.endpoint !== "string" || typeof read.cloud !== "string") return undefined;
    new URL(read.endpoint);
    return read as Recipe;
  } catch { return undefined; }
};
export const isGoogleToolRecipe = (value: string | undefined): boolean => { try { return (JSON.parse(value ?? "null") as { schema?: unknown } | null)?.schema === "EnclavisGoogleToolRecipeV1"; } catch { return false; } };
/** The item a read-one-item tool opened, by id only. Searches, lists and writes open none. */
const opens: Readonly<Record<string, string>> = { mail_read: "threadId", drive_read: "fileId" };
export const openedSource = (operationKey: string, deliveryRecipe: string | undefined, input: Input): { connectionId: string; service: string; itemId: string } | undefined => {
  const recipe = opens[operationKey] === undefined ? undefined : recipeOf(deliveryRecipe, operationKey);
  const service = recipe === undefined ? undefined : cloudService(recipe.cloud), itemId = input[opens[operationKey] ?? ""];
  return recipe === undefined || service === undefined || typeof itemId !== "string" ? undefined : { connectionId: recipe.cloud, service, itemId };
};

class Stop extends Error { constructor(readonly outcome: "refused" | "unreachable" | "uncertain", message: string) { super(message); } }

const record = (value: unknown): Json => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Json : {};
const list = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const text = (value: unknown): string => typeof value === "string" ? value : "";
const given = (value: unknown): string | undefined => typeof value === "string" ? value : undefined;

/** One request to Google with the leased token, worded as the cloud words its failures. */
const requester = (recipe: Recipe, secret: string, budgetMs: number | undefined, withdrawn: (() => boolean) | undefined) => {
  const deadline = Date.now() + Math.max(1, Math.min(120_000, budgetMs ?? 120_000));
  return async (group: Group, method: Method, path: string, query: Record<string, string> = {}, body?: Json): Promise<string> => {
    const name = names[group];
    const target = new URL(`${recipe.endpoint}${path}`);
    for (const [key, value] of Object.entries(query)) target.searchParams.set(key, value);
    const url = target.toString();
    const outside = cloudAddressRefusal(recipe.cloud, "", url);
    if (outside !== undefined) throw new Stop("refused", outside);
    const route = serverRoute(recipe.endpoint, url);
    if ("refusal" in route || !mayCarryCredential(url)) throw new Stop("refused", `Connect will not send the token for ${name} to ${target.host}.`);
    const left = Math.max(1, deadline - Date.now());
    let answer;
    try {
      answer = await sendOutbound({ withdrawn, url, method, headers: { ...cloudHeaders(recipe.cloud), accept: "application/json", authorization: `Bearer ${secret}`, ...(body === undefined ? {} : { "content-type": "application/json" }) }, body: body === undefined ? undefined : JSON.stringify(body), timeoutMs: left, overallTimeoutMs: left, maximumBytes: 8 * 1024 * 1024, ...route });
    } catch (error) {
      const refused = addressRefusal(error);
      if (refused !== undefined) throw new Stop("refused", `Connect will not call ${name} there: ${refused}.`);
      if (method === "POST" && error instanceof OutboundTransportError && error.dispatch === "possibly_sent") throw new Stop("uncertain", `${name} lost its answer, so this may have happened. Check before trying again.`);
      throw new Stop("unreachable", `${name} did not answer. Try again.`);
    }
    if (answer.status === 404) throw new Stop("refused", `${name} has nothing with that id.`);
    if (answer.status === 401 || answer.status === 403) throw new Stop("refused", `${name} refused. The member may need to sign in again in Connections.`);
    if (answer.status >= 300) throw new Stop("refused", `${name} did not do this. Try again.`);
    return answer.body;
  };
};
const parsed = (body: string): Json => { try { const value = JSON.parse(body) as unknown; if (typeof value === "object" && value !== null && !Array.isArray(value)) return value as Json; } catch { /* answered below */ } throw new Stop("refused", "Google gave an answer Connect could not read."); };

const headerOf = (part: unknown, name: string): string => text(list(record(part).headers).find((header) => text(header.name).toLowerCase() === name.toLowerCase())?.value);
const decode = (data: string): string => Buffer.from(data, "base64url").toString("utf8");
const htmlText = (html: string): string => html.replace(/<(style|script)[\s\S]*?<\/\1>/gi, "").replace(/<br\s*\/?>|<\/p>|<\/div>/gi, "\n").replace(/<[^>]+>/g, "")
  .replace(/&nbsp;/g, " ").replace(/&amp;/g, "&").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&#39;|&apos;/g, "'").replace(/&quot;/g, "\"").replace(/\n{3,}/g, "\n\n").trim();
/** The readable text of one message: its plain part, or its HTML part as text. */
const bodyText = (part: unknown): string => {
  const find = (node: Json, type: string): string | undefined => {
    if (node.mimeType === type && typeof record(node.body).data === "string") return decode(record(node.body).data as string);
    for (const child of list(node.parts)) { const found = find(child, type); if (found !== undefined) return found; }
    return undefined;
  };
  const plain = find(record(part), "text/plain");
  if (plain !== undefined) return plain.trim();
  const html = find(record(part), "text/html");
  return html === undefined ? "" : htmlText(html);
};
/** A header value with words outside ASCII, encoded so every mail program reads it. */
const headerWord = (value: string): string => /^[\x20-\x7e]*$/.test(value) ? value : `=?UTF-8?B?${Buffer.from(value).toString("base64")}?=`;

type Send = ReturnType<typeof requester>;
const thread = async (send: Send, threadId: string, format: "metadata" | "full") => {
  const found = parsed(await send("mail", "GET", `/gmail/v1/users/me/threads/${encodeURIComponent(threadId)}`, { format }));
  if (typeof found.id !== "string" || !Array.isArray(found.messages)) throw new Stop("refused", "Google gave an answer Connect could not read.");
  return { id: found.id, messages: list(found.messages) };
};
const summary = (found: { id: string; messages: Json[] }) => ({
  threadId: found.id, subject: headerOf(found.messages[0]?.payload, "Subject"), from: headerOf(found.messages.at(-1)?.payload, "From"), date: headerOf(found.messages.at(-1)?.payload, "Date"),
  snippet: text(found.messages.at(-1)?.snippet), unread: found.messages.some((message) => Array.isArray(message.labelIds) && message.labelIds.includes("UNREAD")), messages: found.messages.length,
});
const eventOf = (event: Json) => ({
  eventId: text(event.id), title: text(event.summary), start: text(record(event.start).dateTime) || text(record(event.start).date), end: text(record(event.end).dateTime) || text(record(event.end).date),
  location: text(event.location), attendees: list(event.attendees).flatMap((attendee) => typeof attendee.email === "string" ? [attendee.email] : []), link: text(event.htmlLink),
});
const fileOf = (file: Json) => ({ fileId: text(file.id), name: text(file.name), kind: text(file.mimeType), modifiedAt: text(file.modifiedTime), link: text(file.webViewLink) });
const exportAs: Record<string, string> = { "application/vnd.google-apps.document": "text/plain", "application/vnd.google-apps.spreadsheet": "text/csv", "application/vnd.google-apps.presentation": "text/plain" };

const run: Record<string, (send: Send, input: Input) => Promise<Json>> = {
  mail_search: async (send, input) => {
    const query = text(input.query);
    const found = list(parsed(await send("mail", "GET", "/gmail/v1/users/me/threads", { maxResults: String(LIST_MAX), q: query.trim() === "" ? "in:inbox" : query })).threads);
    const threads = [];
    // Five at a time, as the cloud reads them.
    for (let at = 0; at < found.length; at += 5) threads.push(...await Promise.all(found.slice(at, at + 5).map(async (item) => summary(await thread(send, text(item.id), "metadata")))));
    return { threads };
  },
  mail_read: async (send, input) => {
    const found = await thread(send, text(input.threadId), "full");
    let budget = TEXT_MAX;
    const messages = found.messages.map((message) => {
      const body = bodyText(message.payload).slice(0, Math.max(0, budget));
      budget -= body.length;
      return { from: headerOf(message.payload, "From"), to: headerOf(message.payload, "To"), cc: headerOf(message.payload, "Cc"), date: headerOf(message.payload, "Date"), text: body };
    });
    return { thread: summary(found), messages };
  },
  mail_send: async (send, input) => {
    const threadId = given(input.threadId), to = text(input.to), cc = given(input.cc), body = text(input.body);
    let subject = given(input.subject) ?? "";
    // A line break in a header would add a header of the caller's own.
    if ([to, cc ?? "", subject].some((value) => /[\r\n]/.test(value))) throw new Stop("refused", "to, cc and subject must each be one line.");
    let replyHeaders: string[] = [];
    if (threadId !== undefined) {
      const found = await thread(send, threadId, "metadata");
      const last = found.messages.at(-1)?.payload;
      const messageId = headerOf(last, "Message-ID") || headerOf(last, "Message-Id");
      const references = headerOf(last, "References");
      const original = headerOf(found.messages[0]?.payload, "Subject");
      if (subject === "") subject = /^re:/i.test(original) ? original : `Re: ${original}`;
      if (messageId !== "") replyHeaders = [`In-Reply-To: ${messageId}`, `References: ${references === "" ? messageId : `${references} ${messageId}`}`];
    }
    const raw = [`To: ${to}`, ...(cc === undefined || cc === "" ? [] : [`Cc: ${cc}`]), `Subject: ${headerWord(subject)}`, ...replyHeaders,
      "MIME-Version: 1.0", "Content-Type: text/plain; charset=UTF-8", "Content-Transfer-Encoding: base64", "", Buffer.from(body).toString("base64")].join("\r\n");
    const sent = parsed(await send("mail", "POST", "/gmail/v1/users/me/messages/send", {}, { raw: Buffer.from(raw).toString("base64url"), ...(threadId === undefined ? {} : { threadId }) }));
    return { sent: true, threadId: text(sent.threadId) };
  },
  mail_archive: async (send, input) => {
    parsed(await send("mail", "POST", `/gmail/v1/users/me/threads/${encodeURIComponent(text(input.threadId))}/modify`, {}, { removeLabelIds: ["INBOX", "UNREAD"] }));
    return { archived: true };
  },
  calendar_events: async (send, input) => {
    const found = parsed(await send("calendar", "GET", "/calendar/v3/calendars/primary/events", { timeMin: text(input.from), timeMax: text(input.to), singleEvents: "true", orderBy: "startTime", maxResults: "50" }));
    return { events: list(found.items).map(eventOf) };
  },
  calendar_add: async (send, input) => {
    const attendees = Array.isArray(input.attendees) ? input.attendees.map(text) : [];
    if ([text(input.title), ...attendees].some((value) => /[\r\n]/.test(value))) throw new Stop("refused", "title and each attendee must be one line.");
    const description = given(input.description);
    const event = parsed(await send("calendar", "POST", "/calendar/v3/calendars/primary/events", { sendUpdates: "all" },
      { summary: text(input.title), start: { dateTime: text(input.start) }, end: { dateTime: text(input.end) }, attendees: attendees.map((email) => ({ email })), ...(description === undefined ? {} : { description }) }));
    return { event: eventOf(event) };
  },
  drive_search: async (send, input) => {
    const words = text(input.query).replace(/['\\]/g, " ").trim();
    const found = parsed(await send("drive", "GET", "/drive/v3/files", { q: words === "" ? "trashed = false" : `fullText contains '${words}' and trashed = false`, pageSize: String(LIST_MAX), ...(words === "" ? { orderBy: "modifiedTime desc" } : {}), fields: "files(id,name,mimeType,modifiedTime,webViewLink)" }));
    return { files: list(found.files).map(fileOf) };
  },
  drive_read: async (send, input) => {
    const path = `/drive/v3/files/${encodeURIComponent(text(input.fileId))}`;
    const file = parsed(await send("drive", "GET", path, { fields: "id,name,mimeType,modifiedTime,webViewLink" }));
    const kind = text(file.mimeType), type = exportAs[kind];
    if (type === undefined && !kind.startsWith("text/") && kind !== "application/json") return { file: fileOf(file), text: "", note: "This file is not text, so only its name shows." };
    const body = type === undefined ? await send("drive", "GET", path, { alt: "media" }) : await send("drive", "GET", `${path}/export`, { mimeType: type });
    return { file: fileOf(file), text: body.slice(0, TEXT_MAX), note: "" };
  },
};

/** One of the eight tools, called with the leased token. */
export const callGoogleTool = async (secret: string | undefined, operationKey: string, deliveryRecipe: string | undefined, input: Input, budgetMs?: number, withdrawn?: () => boolean): Promise<ProtocolAdapterInvocationResultV1> => {
  const recipe = recipeOf(deliveryRecipe, operationKey);
  const tool = run[operationKey];
  if (recipe === undefined || tool === undefined) return { outcome: "refused", message: "This Google tool's recipe is not one Connect knows. Ask Enclavis to offer the account again." };
  if (secret === undefined) return { outcome: "refused", message: "Connect has no token for this Google account, so it did not call Google." };
  try { return { outcome: "answered", result: await tool(requester(recipe, secret, budgetMs, withdrawn), input) }; } catch (error) {
    if (error instanceof Stop) return { outcome: error.outcome, message: error.message };
    throw error;
  }
};
