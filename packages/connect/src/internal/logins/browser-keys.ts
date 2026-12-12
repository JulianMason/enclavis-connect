import { createDecipheriv, pbkdf2Sync } from "node:crypto";
import { execFile } from "node:child_process";
import { credentialLocator, type CredentialStore } from "../credentials/os-credential-store.js";
import { requireUsableKeychain } from "../credentials/keychain-state.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

/**
 * A Chromium browser: where it keeps its profiles and the keychain item that
 * holds the password its logins are sealed with. Each brand names the item
 * "<Brand> Safe Storage" (components/os_crypt/async/browser/keychain_key_provider.mm).
 */
export interface ChromiumBrand {
  readonly name: string;
  /** Under ~/Library/Application Support on a Mac. */
  readonly mac?: string;
  /** Under ~/.config on Linux. */
  readonly linux?: string;
  readonly service: string;
  readonly account: string;
  /** The libsecret application the browser stores its key under on Linux. */
  readonly linuxApp?: string;
}

export const CHROMIUM: readonly ChromiumBrand[] = [
  { name: "Chrome", mac: "Google/Chrome", linux: "google-chrome", service: "Chrome Safe Storage", account: "Chrome", linuxApp: "chrome" },
  { name: "Chromium", mac: "Chromium", linux: "chromium", service: "Chromium Safe Storage", account: "Chromium", linuxApp: "chromium" },
  { name: "Edge", mac: "Microsoft Edge", linux: "microsoft-edge", service: "Microsoft Edge Safe Storage", account: "Microsoft Edge" },
  { name: "Brave", mac: "BraveSoftware/Brave-Browser", linux: "BraveSoftware/Brave-Browser", service: "Brave Safe Storage", account: "Brave", linuxApp: "brave" },
  { name: "Arc", mac: "Arc/User Data", service: "Arc Safe Storage", account: "Arc" },
  { name: "Vivaldi", mac: "Vivaldi", linux: "vivaldi", service: "Vivaldi Safe Storage", account: "Vivaldi" },
  { name: "Opera", mac: "com.operasoftware.Opera", linux: "opera", service: "Opera Safe Storage", account: "Opera" },
];

export type BrowserKey = { readonly password: string; readonly cached: boolean } | { readonly refused: string };

const run = (program: string, args: readonly string[]): Promise<{ readonly code: number; readonly stdout: string }> => new Promise((done) => {
  execFile(program, [...args], { timeout: 120_000, encoding: "utf8", maxBuffer: 64 * 1024 }, (error, stdout) => done({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, stdout }));
});
const locatorOf = (brand: ChromiumBrand) => credentialLocator(`browser-${brand.service}`, "logins_browser_key", 0);

/**
 * The password a Chromium browser seals its logins with. On a Mac Connect
 * asks the keychain once, which shows the macOS Allow prompt, and keeps the
 * password in its own credential store, so a later read never asks again.
 * `ask` false never shows a prompt: a background sync passes it.
 */
export const chromiumPassword = async (brand: ChromiumBrand, credentials: CredentialStore, ask: boolean): Promise<BrowserKey> => {
  if (process.platform === "linux") {
    if (brand.linuxApp === undefined) return { password: "peanuts", cached: false };
    const found = await run("/usr/bin/secret-tool", ["lookup", "xdg:schema", "chrome_libsecret_os_crypt_password_v2", "application", brand.linuxApp]).catch(() => ({ code: -1, stdout: "" }));
    return { password: found.code === 0 && found.stdout.length > 0 ? found.stdout.replace(/\n$/, "") : "peanuts", cached: false };
  }
  if (process.platform !== "darwin") return { refused: `Connect reads ${brand.name} logins on a Mac or on Linux` };
  if (connectEnvironment.scratchKeychain()) return { password: "mock_password", cached: false };
  const kept = await credentials.read(locatorOf(brand)).catch(() => undefined);
  if (kept !== undefined) return { password: kept, cached: true };
  if (!ask) return { refused: `Choose Find my logins to let Connect read ${brand.name} again` };
  if (connectEnvironment.noMacDesktop()) return { refused: `Reading ${brand.name} logins needs the Connect window on this Mac` };
  const read = await requireUsableKeychain().then(() => run("/usr/bin/security", ["find-generic-password", "-s", brand.service, "-a", brand.account, "-w"]), () => ({ code: -2, stdout: "" }));
  if (read.code === 44) return { refused: `${brand.name} has no saved key on this Mac` };
  if (read.code === -2) return { refused: "The keychain is locked. Unlock your Mac, then choose Find my logins again" };
  if (read.code !== 0 || read.stdout.trim().length === 0) return { refused: `macOS did not let Connect read the ${brand.name} key. Choose Import again and choose Allow` };
  const password = read.stdout.replace(/\n$/, "");
  await credentials.put(locatorOf(brand), password).catch(() => undefined);
  return { password, cached: false };
};

/** Drops a kept password that no longer opens the browser's logins, so the next Find asks again. */
export const forgetChromiumPassword = (brand: ChromiumBrand, credentials: CredentialStore): Promise<void> => credentials.remove(locatorOf(brand)).then(() => undefined, () => undefined);

/**
 * Opens one sealed value. v10 on a Mac is the default profile folder, salt
 * "saltysalt"; v11 on a Mac is a profile in another folder, salt "pepper"
 * (chrome/browser/browser_process_impl.cc). On Linux v10 and v11 both use
 * "saltysalt" and one round. Each uses AES-128-CBC with an IV of 16 spaces.
 */
export const openChromiumValue = (password: string): (sealed: Uint8Array) => string | undefined => {
  const linux = process.platform === "linux";
  const keys = new Map<string, Buffer>();
  const keyFor = (tag: string, secret: string): Buffer => {
    const name = `${tag}:${secret}`;
    let key = keys.get(name);
    if (key === undefined) { key = pbkdf2Sync(secret, !linux && tag === "v11" ? "pepper" : "saltysalt", linux ? 1 : 1003, 16, "sha1"); keys.set(name, key); }
    return key;
  };
  return (sealed) => {
    const value = Buffer.from(sealed);
    const tag = value.subarray(0, 3).toString("latin1");
    if (tag !== "v10" && tag !== "v11") return value.length === 0 ? "" : undefined;
    try {
      const decipher = createDecipheriv("aes-128-cbc", keyFor(tag, linux && tag === "v10" ? "peanuts" : password), Buffer.alloc(16, 0x20));
      return Buffer.concat([decipher.update(value.subarray(3)), decipher.final()]).toString("utf8");
    } catch { return undefined; }
  };
};
