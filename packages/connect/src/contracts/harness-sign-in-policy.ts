import type { HarnessSignInProblemV1, HarnessSignInV1 } from "./types.js";

/**
 * Whether Connect offers to reuse a provider's plan sign in that a harness holds, keyed by the
 * plan's provider. The single owner of that choice: a provider not listed is not offered.
 * `ticked` is false when Connect offers it but the person should read the warning first.
 */
export const HARNESS_SIGN_IN_POLICY: Readonly<Record<string, { readonly offered: boolean; readonly ticked: boolean; readonly warning?: string }>> = {
  "OpenAI Codex": { offered: true, ticked: true },
  "Moonshot AI": { offered: true, ticked: true },
  Claude: { offered: false, ticked: false, warning: "Anthropic's terms do not allow apps like Connect to use a Claude plan sign in, so Connect does not offer it." },
};

/** One line on a borrowed sign in: what it means, or why it stopped. The panel and Check again both say it. */
export const borrowedSentence = (harness: string, problem?: HarnessSignInProblemV1): string =>
  problem === "expired" ? `The sign in from ${harness} ran out. Sign in properly to keep using it.`
  : problem === "signed_out" ? `${harness} is no longer signed in. Sign in properly to keep using it.`
  : problem === "keychain_denied" ? `macOS did not let Connect read the sign in from ${harness}. Sign in properly instead.`
  : problem === "not_offered" ? `Connect no longer uses the sign in from ${harness}. Sign in properly instead.`
  : `This uses the sign in from ${harness}, so it stops when ${harness} signs out.`;

/** One line under a found sign in: the provider's warning, that macOS may ask, else whose plan it is. */
export const foundSignInLine = (item: HarnessSignInV1): string => item.warning !== undefined ? item.warning
  : item.keychain ? "macOS may ask once to let Connect read it."
  : `Your ${item.plan}${item.planLabel ? ` ${item.planLabel[0]!.toUpperCase()}${item.planLabel.slice(1)}` : ""} plan.`;
