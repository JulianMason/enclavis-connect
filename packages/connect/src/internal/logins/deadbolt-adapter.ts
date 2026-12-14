import type { ProtocolAdapter } from "../protocols/registry.js";
import type { ToolCallChannel, ToolCallResult, ToolSourceProbe } from "../upstream/mcp-client.js";
import { deadboltEnvironment, runDeadbolt } from "./deadbolt-run.js";
import { LOCKED, LOGIN_METHODS, readSavedLogin, SAVE_LOGIN, sameSite, savedSite, takeClearedLogin, USE_LOGIN } from "./login-gate.js";
import { saveLogin } from "./logins-browsers.js";
import { withLoginsOpen } from "./logins-setup.js";

// Tools that ask Deadbolt itself to show a window or drive a browser. Connect's own approval stands for them.
const hidden = new Set(["deadbolt_ask", "deadbolt_browser_fill", "deadbolt_browser_fill_status"]);

const useLoginSchema = JSON.stringify({
  type: "object",
  additionalProperties: false,
  required: ["login", "url"],
  properties: {
    login: { type: "string", minLength: 1, description: "The exact title of a saved login, as deadbolt_list_items shows it." },
    url: { type: "string", minLength: 1, description: "The full address to call. It must be on the login's own site: the same scheme, host and port, with https, or http to 127.0.0.1 or ::1." },
    method: { type: "string", enum: LOGIN_METHODS, description: "The HTTP method. GET when left out." },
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

const saveLoginTool = {
  operationKey: SAVE_LOGIN,
  label: "Save a login",
  description: "Saves a login you just made or changed, at a sign-up or a password change, straight into Logins. If Logins has a login with the same title and user name, its password changes. The answer names the login; the password never comes back.",
  inputSchema: JSON.stringify({
    type: "object",
    additionalProperties: false,
    required: ["url", "username", "password"],
    properties: {
      url: { type: "string", minLength: 1, description: "The address of the site the login is for." },
      username: { type: "string", description: "The user name or email the site knows." },
      password: { type: "string", minLength: 1, description: "The password you set on the site." },
      title: { type: "string", description: "The title to save it under. The site's host when left out." },
    },
  }),
  deliveryRecipe: JSON.stringify({ schema: "McpDeliveryRecipeV1", operationKey: SAVE_LOGIN }),
};

const refused = (message: string): ToolCallResult => ({ outcome: "refused", message });
// The body is cut where Connect can still return it whole; the status record after it then never arrives, and the call reports that.
const ANSWER_BYTES = 192 * 1024;
const STATUS = /\nconnect-status (\d{3}) (\d+)$/;

/**
 * Logins through Deadbolt's own MCP server, plus `use_login`.
 *
 * Deadbolt's tools pass through as they are: they name items and fields and
 * never carry a value. They run with Deadbolt's own fixed environment, not
 * the one stored with the connection. `use_login` reaches here only after
 * Connect's login gate found the item, checked the site and the person
 * allowed it; the gate hands over the checked request by its invocation.
 * Connect then opens a locked vault for this use alone, checks the item and
 * its site once more in the live vault, and `deadbolt run --broker` sends it, so curl
 * holds only a placeholder and Deadbolt puts the password on the request as
 * it leaves. The password is never in Connect's memory.
 */
export const createDeadboltAdapter = (probe: ToolSourceProbe, calls: ToolCallChannel): ProtocolAdapter => ({
  discoverTools: async (source) => {
    const found = await probe.discoverTools(source, JSON.stringify(deadboltEnvironment()));
    if (found === undefined || found.tools.length === 0) return found;
    return { ...found, tools: [...found.tools.filter((tool) => !hidden.has(tool.operationKey)), useLoginTool, saveLoginTool] };
  },
  callTool: async (source, _secret, operationKey, _recipe, input, budgetMs, _audience, context) => {
    if (hidden.has(operationKey)) return refused("Connect does not offer this Deadbolt tool");
    if (operationKey === SAVE_LOGIN) {
      const login = readSavedLogin(input);
      if (typeof login === "string") return refused(login);
      return withLoginsOpen(async (): Promise<ToolCallResult> => {
        if (context?.withdrawn?.()) return refused("The schedule stopped before saving the login.");
        const saved = await saveLogin(login);
        if (saved === undefined) return refused(`Logins did not save the login for ${login.title}`);
        return { outcome: "answered", result: { content: [{ type: "text", text: JSON.stringify({ login: login.title, origin: login.origin, status: saved }) }] } };
      }, refused);
    }
    if (operationKey !== USE_LOGIN) return calls.callTool(source, JSON.stringify(deadboltEnvironment()), operationKey, input, budgetMs, context?.withdrawn);
    const cleared = takeClearedLogin(context?.invocationId);
    if (cleared === undefined) return refused("Connect did not check this use of a login, so it did not send it");
    const { request: asked, itemId, title } = cleared;
    return withLoginsOpen(async (): Promise<ToolCallResult> => {
      const site = await savedSite(itemId);
      if (context?.withdrawn?.()) return refused("The schedule stopped before the call.");
      if (site === "locked") return refused(LOCKED);
      if (site === undefined || !sameSite(site, asked.target)) return refused(`the login ${title} is not for ${asked.target.origin}`);
      if (!/^[0-9a-f]{32}$/.test(itemId)) return refused("the login has no item Connect can name");
      const route = `c=${asked.target.origin},bearer=deadbolt://logins/${itemId}/password${asked.header === undefined ? "" : `,header=${asked.header}`},env=LOGIN_SECRET,base-env=LOGIN_BASE,method=${asked.method}`;
      const carried = asked.header === undefined ? "Authorization: Bearer {{LOGIN_SECRET}}" : `${asked.header}: {{LOGIN_SECRET}}`;
      const curl = ["/usr/bin/curl", "-q", "-sS", "--globoff", "-X", asked.method, "--variable", "%LOGIN_SECRET", "--variable", "%LOGIN_BASE", "--expand-url", `{{LOGIN_BASE}}${asked.target.pathname}${asked.target.search}`, "--expand-header", carried,
        ...asked.headers.flatMap(([name, value]) => ["-H", `${name}: ${value}`]), ...(asked.body === undefined ? [] : ["--data-raw", asked.body]), "-w", "\nconnect-status %{http_code} %{exitcode}"];
      const ran = await runDeadbolt(["run", "--broker", "--route", route, "--", ...curl], undefined, { ...(budgetMs === undefined ? {} : { timeoutMs: budgetMs }), outputBytes: ANSWER_BYTES });
      if (ran.code === 3) return refused(LOCKED);
      if (ran.code === 4) return refused("Logins refused this use of the login");
      const record = STATUS.exec(ran.stdout);
      if (ran.code !== 0 || record === null || record[2] !== "0" || record[1] === "000") return { outcome: "uncertain", message: ran.overflow === true ? `the answer to the request with ${title} was larger than Connect returns, so it may have arrived` : `the request with ${title} did not finish, so it may or may not have arrived` };
      return { outcome: "answered", result: { content: [{ type: "text", text: JSON.stringify({ login: title, origin: asked.target.origin, method: asked.method, status: Number(record[1]), body: ran.stdout.slice(0, record.index) }) }] } };
    }, refused);
  },
});
