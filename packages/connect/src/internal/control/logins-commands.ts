import type { DatabaseSync } from "node:sqlite";
import { isWireObject, parseWireValue, type WireObject, type WireValue } from "../agents/wire-value.js";
import type { Logins } from "../logins/logins-setup.js";
import { savedLogins } from "../logins/login-gate.js";
import { forgetLogin, grantLogin } from "../persistence/login-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import { setTrust } from "../trust/trust-settings.js";
import type { CommandResponse } from "./connection-commands.js";

const answer = (value: unknown): CommandResponse => ({ status: 200, body: JSON.stringify(value) });
const needsWindow = (): CommandResponse => ({ status: 403, body: JSON.stringify({ error: "connect_window_required", message: "This shows your recovery kit or lets logins be used with less asking, so it needs the Connect window." }) });
// Each of these shows the recovery kit, adds logins, opens the vault or lets a login be used without asking.
const windowOnly = (input: WireObject): boolean => input.op === "create" || input.op === "import" || input.op === "import_sources" || input.op === "export" || input.op === "unlock" || input.op === "always"
  || (input.op === "allow_all" || input.op === "sync") && input.on === true;

/**
 * Runs the Logins routes. The control action checked the input and that the
 * person asked; `window` says whether the ask came from the Connect window,
 * since a harness can run the command line too.
 */
export const handleLogins = async (path: string, raw: string, database: DatabaseSync | undefined, logins: Logins | undefined, context: string, registrationsChanged?: () => Promise<void>): Promise<CommandResponse> => {
  if (database === undefined || logins === undefined) return { status: 503, body: JSON.stringify({ error: "logins_unavailable" }) };
  let parsed: WireValue | undefined;
  try { parsed = parseWireValue(JSON.parse(raw)); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_logins_command" }) }; }
  if (!isWireObject(parsed) || !isWireObject(parsed.input)) return { status: 400, body: JSON.stringify({ error: "invalid_logins_command" }) };
  const input = parsed.input;
  if (path === "/governance/logins") return answer(await logins.status());
  if (path !== "/governance/logins-change") return { status: 404, body: JSON.stringify({ error: "not_found" }) };
  if (windowOnly(input) && parsed.window !== true) return needsWindow();
  const at = new Date().toISOString();
  if (input.op === "create") { const made = await logins.create(context); await registrationsChanged?.(); return answer(made); }
  if (input.op === "unlock") return answer(await logins.unlock());
  if (input.op === "lock") return answer(await logins.lock());
  if (input.op === "import") return answer(await logins.importFile(String(input.path)));
  if (input.op === "find") return answer(await logins.find());
  if (input.op === "import_sources") return answer(await logins.importSources((input.ids as readonly WireValue[]).map(String), typeof input.primaryPassword === "string" ? input.primaryPassword : undefined));
  if (input.op === "sync") return answer(await logins.setSync(String(input.id), input.on === true));
  if (input.op === "export") return answer(await logins.beginExport(input.app === "chrome" ? "chrome" : "passwords"));
  if (input.op === "export_cancel") return answer(await logins.cancelExport());
  if (input.op === "always" || input.op === "ask") {
    const id = typeof input.id === "string" && /^[0-9a-f]{32}$/.test(input.id) ? input.id : undefined;
    if (id === undefined) return { status: 400, body: JSON.stringify({ error: "invalid_logins_command" }) };
    if (input.op === "ask") forgetLogin(database, id);
    else {
      // Always allow binds to the item as it is now: its vault, title and site. Any later change asks again.
      const login = (await savedLogins())?.find((saved) => saved.itemId === id);
      if (login?.site === undefined) return { status: 409, body: JSON.stringify({ error: "login_not_found", message: "Unlock Logins, then choose a login that has a site saved." }) };
      grantLogin(database, { vaultId: login.vaultId, itemId: id, title: login.title, site: login.site.origin }, at);
    }
  } else if (input.op === "allow_all") setTrust(database, "home", "logins_allow_all", input.on === true, at);
  else return { status: 400, body: JSON.stringify({ error: "invalid_logins_command" }) };
  projectionChanged(database);
  return answer(await logins.status());
};
