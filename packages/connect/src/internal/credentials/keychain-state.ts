import { execFile } from "node:child_process";

/**
 * Whether this Mac user's default keychain can be used without a system dialog.
 *
 * `security` has no switch that turns its dialogs off. Asked for an item in a
 * locked keychain it asks the owner to unlock it, and asked to store an item
 * with no default keychain it asks the owner to create one. So no
 * `security` command runs until this check says the default keychain exists and
 * is unlocked. The check switches user interaction off for its own process
 * before it asks, reads only the keychain's state and never an item, so it
 * cannot raise a dialog itself.
 */
export type KeychainState = "ready" | "missing" | "locked" | "unchecked";

/* A named keychain file comes in through the environment, so its path is never read as code. */
const program = (named: boolean): string => [
  "ObjC.import(\"Security\");",
  "$.SecKeychainSetUserInteractionAllowed(false);",
  `var keychain = Ref(); var error = ${named ? "$.SecKeychainOpen($.NSProcessInfo.processInfo.environment.objectForKey(\"ENCLAVIS_CONNECT_KEYCHAIN_FILE\").js, keychain)" : "$.SecKeychainCopyDefault(keychain)"}; var status = Ref();`,
  "error !== 0 ? \"error \" + error : ((error = $.SecKeychainGetStatus(keychain[0], status)) !== 0 ? \"error \" + error : \"status \" + status[0]);",
].join(" ");
// errSecNoDefaultKeychain, and errSecNoSuchKeychain for a default whose file is gone.
const missingErrors = new Set(["-25307", "-25294"]);
const unlockedBit = 1;
// A usable keychain is shown as usable for this long, so a lock reaches the status line within it.
const shownForMs = 10_000;

/* What the status line last saw. Only the status line reads it. */
let last: { readonly state: KeychainState; readonly at: number } | undefined;
let checking: Promise<KeychainState> | undefined;

const stateOf = (said: string): KeychainState => {
  const status = /^status (\d+)$/.exec(said);
  if (status !== null) return (Number(status[1]) & unlockedBit) === unlockedBit ? "ready" : "locked";
  const error = /^error (-?\d+)$/.exec(said);
  return error !== null && missingErrors.has(error[1]) ? "missing" : "unchecked";
};

/** One check of the default keychain, or of the named keychain file, started now and shared with nobody. With no Mac keychain there is no dialog to raise. */
const probe = (keychain?: string): Promise<KeychainState> => process.platform !== "darwin" ? Promise.resolve("ready") : new Promise<KeychainState>((resolve) => {
  const env = keychain === undefined ? process.env : { ...process.env, ENCLAVIS_CONNECT_KEYCHAIN_FILE: keychain };
  execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", program(keychain !== undefined)], { timeout: 10_000, encoding: "utf8", env }, (_error, stdout) => resolve(stateOf(String(stdout ?? "").trim())));
});

/** Checks the default keychain for the status line. Status checks already under way are shared. */
export const checkKeychain = (): Promise<KeychainState> => checking ??= probe().then((state) => {
  last = { state, at: Date.now() };
  checking = undefined;
  return state;
});

/**
 * The keychain's state for the status line. A usable answer is kept for a
 * while; any other answer is checked again on every read, so an owner who
 * unlocks or creates the keychain sees it work on the next look, with no
 * restart.
 */
export const currentKeychain = async (): Promise<KeychainState> =>
  last !== undefined && last.state === "ready" && Date.now() - last.at <= shownForMs ? last.state : await checkKeychain();

export class KeychainUnavailableError extends Error {
  constructor(readonly state: Exclude<KeychainState, "ready">) {
    super(state === "missing" ? "the macOS credential store is unavailable because this Mac user has no default keychain"
      : state === "locked" ? "the macOS credential store is unavailable because the keychain is locked"
        : "the macOS credential store is unavailable because Connect could not check the keychain");
  }
}

/**
 * Resolves when a `security` command cannot raise a dialog; otherwise throws
 * without running one. Called before every command, each time with its own
 * check: no earlier answer, and no status line check, stands in for it.
 */
export const requireUsableKeychain = async (keychain?: string): Promise<void> => {
  // Remaining race: a lock that lands between this check and the spawn that follows it.
  const state = await probe(keychain);
  if (state !== "ready") throw new KeychainUnavailableError(state);
};

/**
 * Resolves when a harness can read its own sign ins without a dialog. With no
 * default keychain it keeps none there, and a read finds none without asking,
 * since macOS asks to create a keychain only to store an item. So only a
 * locked or unchecked keychain stops a read; a write still needs one ready.
 */
export const requireReadableKeychain = async (): Promise<void> => {
  const state = await probe();
  if (state !== "ready" && state !== "missing") throw new KeychainUnavailableError(state);
};
