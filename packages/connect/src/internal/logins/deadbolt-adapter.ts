import type { ContractJsonObjectV1 } from "../../contracts/types.js";
import type { ProtocolAdapter } from "../protocols/registry.js";
import type { ToolCallChannel, ToolCallResult, ToolSourceProbe } from "../upstream/mcp-client.js";
import { environmentOf, fileSha256, parseStdioSource } from "../upstream/stdio-source.js";
import { runDeadbolt } from "./deadbolt-run.js";

/** The one tool Connect adds to Logins: a request sent with a saved login, run by Deadbolt's broker after Connect allows it. */
export const USE_LOGIN = "use_login";

// Tools that ask Deadbolt itself to show a window or drive a browser. Connect's own approval stands for them.
const hidden = new Set(["deadbolt_ask", "deadbolt_browser_fill", "deadbolt_browser_fill_status"]);
const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"] as const;

const useLoginSchema = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["login", "url"],
  properties: {
    login: { type: "string", minLength: 1, description: "The exact title of a saved login, as deadbolt_list_items shows it." },
    url: { type: "string", minLength: 1, description: "The full address to call. It must be on the login's own site, with https, or http on this computer." },
    method: { type: "string", enum: methods, description: "The HTTP method. GET when left out." },
    header: { type: "string", description: "The header that carries the login's password, such as X-Api-Key. When left out it goes as Authorization: Bearer." },
    headers: { type: "object", additionalProperties: { type: "string" }, description: "Other headers to send, by name." },
    body: { type: "string", description: "The request body, as text." },
  },
});

const useLoginTool = {
  operationKey: USE_LOGIN,
  label: "Use a login",
  description: "Sends one HTTP request with a saved login's password, without showing the password. Connect asks the person first unless they allowed this login. The answer has the status and the body; the password never comes back.",
  inputSchema: useLoginSchema,
  deliveryRecipe: JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey: USE_LOGIN }),
};

const loopback = (host: string): boolean => ["127.0.0.1", "[::1]", "::1", "localhost"].includes(host);
const siteOf = (host: string): string => host.toLowerCase().replace(/^www\./, "");
const safeHeader = (name: string): boolean => /^[A-Za-z0-9-]{1,128}$/.test(name);
const safeValue = (value: string): boolean => !/[\r\n\0]/.test(value);
const refused = (message: string): ToolCallResult => ({ outcome: "refused", message });

interface LoginRequest { readonly login: string; readonly target: URL; readonly method: string; readonly header?: string; readonly headers: readonly (readonly [string, string])[]; readonly body?: string }

/** The request as asked, or why Connect will not send it. */
const readRequest = (input: ContractJsonObjectV1): LoginRequest | string => {
  const { login, url, method = "GET", header, headers = {}, body } = input as Record<string, unknown>;
  if (typeof login !== "string" || login.trim().length === 0) return "name the login by its exact title";
  if (typeof url !== "string") return "give the full address to call";
  let target: URL;
  try { target = new URL(url); } catch { return "the address is not a full URL"; }
  if (!(target.protocol === "https:" || (target.protocol === "http:" && loopback(target.hostname)))) return "a login goes only over https, or over http to this computer";
  if (target.username !== "" || target.password !== "") return "the address must not carry a user name or password";
  if (target.origin.includes(",") || target.pathname.includes("{{") || target.search.includes("{{")) return "the address has characters Connect cannot pass on safely";
  if (typeof method !== "string" || !(methods as readonly string[]).includes(method)) return `the method must be one of ${methods.join(", ")}`;
  if (header !== undefined && (typeof header !== "string" || !safeHeader(header))) return "the header name is not valid";
  if (typeof headers !== "object" || headers === null || Array.isArray(headers)) return "headers must be names with text values";
  const extra = Object.entries(headers);
  const carrier = (header ?? "authorization").toLowerCase();
  if (extra.some(([name, value]) => typeof value !== "string" || !safeHeader(name) || !safeValue(value) || name.toLowerCase() === carrier)) return "a header is not valid, or names the header that carries the login";
  if (body !== undefined && typeof body !== "string") return "the body must be text";
  return { login: login.trim(), target, method, ...(header === undefined ? {} : { header }), headers: extra as [string, string][], ...(body === undefined ? {} : { body }) };
};

const textOf = (answer: ToolCallResult): string | undefined => {
  if (answer.outcome !== "answered") return undefined;
  const content = answer.result.content;
  const first = Array.isArray(content) ? content[0] as { text?: unknown } | undefined : undefined;
  return typeof first?.text === "string" ? first.text : undefined;
};

/**
 * Logins through Deadbolt's own MCP server, plus `use_login`.
 *
 * Deadbolt's tools pass through as they are: they name items and fields and
 * never carry a value. `use_login` reaches here only after Connect's approval,
 * or the person's Always allow. It finds the one login with that exact title,
 * checks the address is on that login's own site, and runs `deadbolt run
 * --broker`, so curl holds only a placeholder and Deadbolt puts the password
 * on the request as it leaves. The password is never in Connect's memory.
 */
export const createDeadboltAdapter = (probe: ToolSourceProbe, calls: ToolCallChannel): ProtocolAdapter => ({
  discoverTools: async (source, secret) => {
    const found = await probe.discoverTools(source, secret);
    if (found === undefined || found.tools.length === 0) return found;
    return { ...found, tools: [...found.tools.filter((tool) => !hidden.has(tool.operationKey)), useLoginTool] };
  },
  callTool: async (source, secret, operationKey, _recipe, input, budgetMs) => {
    if (hidden.has(operationKey)) return refused("Connect does not offer this Deadbolt tool");
    if (operationKey !== USE_LOGIN) return calls.callTool(source, secret, operationKey, input, budgetMs);
    const asked = readRequest(input);
    if (typeof asked === "string") return refused(asked);
    const listed = await calls.callTool(source, secret, "deadbolt_list_items", { query: asked.login, limit: Number.MAX_SAFE_INTEGER }, budgetMs);
    const text = textOf(listed);
    if (text === undefined) return listed.outcome === "answered" ? refused("Logins did not list its items") : listed;
    let items: readonly { id?: unknown; short?: unknown; title?: unknown; kind?: unknown }[];
    try { items = (JSON.parse(text) as { items?: typeof items }).items ?? []; } catch { return refused(/locked/i.test(text) ? "Logins is locked. Ask the person to unlock it in Connect." : "Logins did not list its items"); }
    const matches = items.filter((item) => item.kind === "login" && typeof item.title === "string" && item.title.toLowerCase() === asked.login.toLowerCase());
    if (matches.length !== 1 || typeof matches[0]!.short !== "string") return refused(matches.length === 0 ? `no login is titled ${asked.login}` : `more than one login is titled ${asked.login}; give each its own title`);
    const short = matches[0]!.short;
    const parsed = parseStdioSource(source);
    if (parsed === undefined || await fileSha256(parsed.command).catch(() => undefined) !== parsed.sha256) return refused("the Logins program changed after it was set up");
    const environment = environmentOf(secret);
    const site = await runDeadbolt(parsed.command, ["read", `deadbolt://logins/${short}/url`], environment, undefined, budgetMs);
    if (site.code === 3) return refused("Logins is locked. Ask the person to unlock it in Connect.");
    let saved: URL | undefined;
    try { saved = new URL(site.stdout.trim()); } catch { saved = undefined; }
    if (site.code !== 0 || saved === undefined) return refused(`the login ${asked.login} has no site saved, so Connect does not know where it may go`);
    if (siteOf(saved.hostname) !== siteOf(asked.target.hostname)) return refused(`the login ${asked.login} is for ${saved.hostname}, not ${asked.target.hostname}`);
    const route = `c=${asked.target.origin},bearer=deadbolt://logins/${short}/password${asked.header === undefined ? "" : `,header=${asked.header}`},env=LOGIN_SECRET,base-env=LOGIN_BASE,method=${asked.method}`;
    const carried = asked.header === undefined ? "Authorization: Bearer {{LOGIN_SECRET}}" : `${asked.header}: {{LOGIN_SECRET}}`;
    const curl = ["/usr/bin/curl", "-q", "-sS", "-X", asked.method, "--variable", "%LOGIN_SECRET", "--variable", "%LOGIN_BASE", "--expand-url", `{{LOGIN_BASE}}${asked.target.pathname}${asked.target.search}`, "--expand-header", carried,
      ...asked.headers.flatMap(([name, value]) => ["-H", `${name}: ${value}`]), ...(asked.body === undefined ? [] : ["--data-raw", asked.body]), "-w", "\n%{http_code}"];
    const ran = await runDeadbolt(parsed.command, ["run", "--broker", "--route", route, "--", ...curl], environment, undefined, budgetMs);
    if (ran.code === 3) return refused("Logins is locked. Ask the person to unlock it in Connect.");
    if (ran.code === 4) return refused("Logins refused this use of the login");
    if (ran.code !== 0) return { outcome: "uncertain", message: `the request with ${asked.login} did not finish, so it may or may not have arrived` };
    const end = ran.stdout.lastIndexOf("\n");
    const status = Number(ran.stdout.slice(end + 1).trim());
    return { outcome: "answered", result: { content: [{ type: "text", text: JSON.stringify({ login: matches[0]!.title, status: Number.isInteger(status) ? status : null, body: end < 0 ? "" : ran.stdout.slice(0, end) }) }] } };
  },
});
