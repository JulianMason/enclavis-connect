import type { DatabaseSync } from "node:sqlite";
import type { InputVerdictV1 } from "../toolkits/input-rules.js";
import { loginAlwaysAllowed } from "../persistence/login-store.js";
import { trustOn } from "../trust/trust-settings.js";
import { isDeadboltSource } from "../upstream/deadbolt-pin.js";
import { USE_LOGIN } from "./deadbolt-adapter.js";

/**
 * Whether a use of a saved login asks the person first.
 *
 * Ask each time is the default. Allow all logins, or Always allow on this
 * login, lets it run without asking. Both are read at the call, so a change
 * holds from the next use. Only `use_login` on the Logins connection is
 * judged here; an input rule the person wrote stands over this.
 */
export const loginVerdict = (database: DatabaseSync, source: string | undefined, operationKey: string, input: unknown): InputVerdictV1 | undefined => {
  if (operationKey !== USE_LOGIN || source === undefined || !isDeadboltSource(source)) return undefined;
  const asked = typeof input === "object" && input !== null ? input as { login?: unknown; url?: unknown } : {};
  const title = typeof asked.login === "string" ? asked.login.trim() : "";
  if (trustOn(database, "logins_allow_all") || (title.length > 0 && loginAlwaysAllowed(database, title))) return { effect: "allow", reason: "" };
  let host = "an address it did not name";
  try { host = new URL(String(asked.url)).host; } catch { /* the call is refused later for its address */ }
  return { effect: "ask", reason: `It sends your login ${title.length > 0 ? title : "(no title)"} to ${host}.` };
};
