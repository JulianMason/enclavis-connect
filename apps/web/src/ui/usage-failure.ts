import type { UsageCallV1 } from "../../../../packages/connect/src/contracts/usage-types";

/** Calls that went out and may have finished: the harness holds the only answer. */
const UNKNOWN = "Check the harness for its result before you try again.";
const RESEND = "Nothing was sent. Try again.";

/** What to do about a call that settled without an answer, by the daemon's
 *  own reason. The daemon's message says the cause; these say the fix. */
const FIX: Readonly<Record<string, string>> = {
  unsupported_model_dialect: "Give this harness a model from a connection that speaks the way it asks.",
  provider_rejected: "Check what the provider said, then try again.",
  not_sent: RESEND,
  credential_unavailable: "Open this connection and sign in or add its key again.",
  authority_changed: RESEND,
  target_stale: RESEND,
  unsafe_endpoint: "Check this connection's address. Connect sends keys only to a secure public address.",
  provider_timeout: UNKNOWN,
  connection_lost: UNKNOWN,
  process_crash: UNKNOWN,
  effect_unknown: UNKNOWN,
  partial_stream: UNKNOWN,
  provider_refusal: "Try again.",
  provider_failure: "Try again.",
  local_failure: "Try again.",
  dispatch_failed: "Try again.",
};

/** Why a call failed and what to do, in one sentence pair; a call that
 *  carries no failure says nothing more. */
export const failureWords = (call: UsageCallV1): string | undefined => {
  if (call.failure === undefined) return undefined;
  const fix = FIX[call.failure.reason];
  return fix === undefined ? call.failure.message : `${call.failure.message} ${fix}`;
};
