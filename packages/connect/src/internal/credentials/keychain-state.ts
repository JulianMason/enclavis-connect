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

const program = [
  "ObjC.import(\"Security\");",
  "$.SecKeychainSetUserInteractionAllowed(false);",
  "var keychain = Ref(); var error = $.SecKeychainCopyDefault(keychain); var status = Ref();",
  "error !== 0 ? \"error \" + error : ((error = $.SecKeychainGetStatus(keychain[0], status)) !== 0 ? \"error \" + error : \"status \" + status[0]);",
].join(" ");
// errSecNoDefaultKeychain, and errSecNoSuchKeychain for a default whose file is gone.
const missingErrors = new Set(["-25307", "-25294"]);
const unlockedBit = 1;
// A burst of commands for one credential shares one check; a lock after it is caught by the next burst.
const freshForMs = 1_500;
// A usable keychain is shown as usable for this long, so a lock reaches the status line within it.
const shownForMs = 10_000;

let last: { readonly state: KeychainState; readonly at: number } | undefined;
let checking: Promise<KeychainState> | undefined;

const stateOf = (said: string): KeychainState => {
  const status = /^status (\d+)$/.exec(said);
  if (status !== null) return (Number(status[1]) & unlockedBit) === unlockedBit ? "ready" : "locked";
  const error = /^error (-?\d+)$/.exec(said);
  return error !== null && missingErrors.has(error[1]) ? "missing" : "unchecked";
};

/** Checks the default keychain now. Checks already under way are shared. */
export const checkKeychain = (): Promise<KeychainState> => checking ??= new Promise<KeychainState>((resolve) => {
  execFile("/usr/bin/osascript", ["-l", "JavaScript", "-e", program], { timeout: 10_000, encoding: "utf8" }, (_error, stdout) => {
    const state = stateOf(String(stdout ?? "").trim());
    last = { state, at: Date.now() };
    checking = undefined;
    resolve(state);
  });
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
  constructor(state: Exclude<KeychainState, "ready">) {
    super(state === "missing" ? "the macOS credential store is unavailable because this Mac user has no default keychain"
      : state === "locked" ? "the macOS credential store is unavailable because the keychain is locked"
        : "the macOS credential store is unavailable because Connect could not check the keychain");
  }
}

/** Resolves when a `security` command cannot raise a dialog; otherwise throws without running one. */
export const requireUsableKeychain = async (): Promise<void> => {
  const state = last !== undefined && Date.now() - last.at <= freshForMs ? last.state : await checkKeychain();
  if (state !== "ready") throw new KeychainUnavailableError(state);
};
