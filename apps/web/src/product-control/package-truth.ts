import { listed } from "../data/say";

/* ==================== what a package truly does now ====================

   The page says what Connect's receipts say: the lifecycle the package settled
   in, and the copy each harness holds. The owner's last request is never the
   answer, because a change that failed leaves the request behind and not the
   result. A switch drawn from the request read Off while a harness still held
   the skill. */

type Lifecycle = string;

/** A change is still running, so there is nothing to press yet. */
export const packageBusy = (lifecycle: Lifecycle): boolean => lifecycle === "staged" || lifecycle === "applying" || lifecycle === "updating";

/** On means a harness has it, or Connect settled it on. */
export const packageOn = (lifecycle: Lifecycle, holders: readonly string[]): boolean =>
  lifecycle === "enabled" || lifecycle === "updating" || holders.length > 0;

/** What went wrong and what to do, when the receipts disagree with each other or a change stopped. */
export const packageTrouble = (lifecycle: Lifecycle, desired: "enabled" | "disabled", holders: readonly string[], unsettled: readonly string[] = []): string | undefined => {
  const who = listed([...holders]);
  const has = holders.length === 1 ? "has" : "have";
  const maybe = unsettled.length ? ` ${listed([...unsettled])} may still have its copy.` : "";
  if (lifecycle === "recovery_required") return `A change stopped part way.${holders.length ? ` ${who} still ${has} its copy.` : ""}${maybe} Select Recover to finish it or put it back.`;
  if (lifecycle === "failed") return desired === "disabled"
    ? `Turning it off did not finish. ${holders.length ? `${who} still ${has} its copy.` : maybe ? maybe.trim() : "No harness has it."} Turn it on to make it whole, then turn it off again.`
    : `Turning it on did not finish. ${holders.length ? `Only ${who} ${has} its copy.` : "No harness has it yet."} Turn it on to try again.`;
  if (lifecycle === "disabled" && holders.length > 0) return `It is off, but ${who} still ${has} its copy. Select Take it out to remove ${holders.length === 1 ? "the copy" : "every copy"}.`;
  return undefined;
};

/** The word on the one button that makes a troubled package whole, the same on every page. */
export const packageFixWord = (lifecycle: Lifecycle): string => lifecycle === "recovery_required" ? "Recover" : lifecycle === "disabled" ? "Take it out" : "Turn it on";

/** The one command the daemon accepts from this lifecycle for what the owner asked. */
export const packageCommand = (lifecycle: Lifecycle, wantOn: boolean): "enable" | "disable" | "recover" | undefined => {
  if (lifecycle === "recovery_required") return "recover";
  if (packageBusy(lifecycle)) return undefined;
  if (wantOn) return lifecycle === "disabled" || lifecycle === "failed" ? "enable" : undefined;
  /* Off with copies left behind: turning it off again takes them out. */
  return lifecycle === "enabled" || lifecycle === "disabled" ? "disable" : undefined;
};

/** The command behind the fix word: a package left off with copies is made whole by taking them out, every other trouble by the way back on. */
export const packageMend = (lifecycle: Lifecycle, trouble: string | undefined): "enable" | "disable" | "recover" | undefined =>
  lifecycle === "disabled" && trouble !== undefined ? "disable" : packageCommand(lifecycle, true);
