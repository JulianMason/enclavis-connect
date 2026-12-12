// The person's own Chrome, in the scratch HOME: a second scratch Chrome whose profile sits where
// Chrome keeps it on a Mac. Logins are saved, changed and removed through Chrome's own password
// manager page, as the person does in Settings. It seals them with the mock keychain password.
import { join } from "node:path";
import { openBrowser } from "./browser.mjs";
import { fail } from "./scratch.mjs";

export const chromeProfile = (ctx) => join(ctx.home, "Library", "Application Support", "Google", "Chrome");

/** Opens the scratch Chrome at its password manager. The runner stops it when the journey ends. */
export const openPersonalChrome = async (ctx) => {
  const chrome = await openBrowser(ctx, { profile: chromeProfile(ctx), log: join(ctx.dir, "personal-chrome.log") });
  await chrome.go("chrome://password-manager/passwords");
  const call = async (expression) => {
    const answer = await chrome.evaluate(`(${expression}).then((value) => ({ value }), (error) => ({ error: String(error && error.message || error) }))`);
    if (answer?.error) fail(`Chrome's password manager refused: ${answer.error}`, join(ctx.dir, "personal-chrome.log"));
    return answer?.value;
  };
  const list = () => call("chrome.passwordsPrivate.getSavedPasswordList()");
  const entry = async (url, username) => {
    const { hostname, origin } = new URL(url);
    // Chrome names a site by its host, and a site on a port by its full origin.
    const listed = await list();
    const found = listed.find((item) => item.username === username && (item.affiliatedDomains ?? []).some((domain) => domain.name === hostname || domain.url?.startsWith(origin)));
    if (!found) fail(`Chrome has no saved login for ${username} at ${origin}. It lists: ${listed.flatMap((item) => (item.affiliatedDomains ?? []).map((domain) => `${item.username} ${domain.name} ${domain.url}`)).join("; ")}.`, join(ctx.dir, "personal-chrome.log"));
    return found;
  };
  return {
    list,
    save: (url, username, password) => call(`chrome.passwordsPrivate.addPassword(${JSON.stringify({ url, username, password, note: "", useAccountStore: false })})`),
    change: async (url, username, password) => call(`chrome.passwordsPrivate.changeCredential(${JSON.stringify({ ...await entry(url, username), password })})`),
    remove: async (url, username) => { const found = await entry(url, username); return call(`Promise.resolve(chrome.passwordsPrivate.removeCredential(${found.id}, ${JSON.stringify(found.storedIn)}))`); },
  };
};
