import { HARNESS_LEFT_TEXT, HARNESS_STOPPED_TEXT, refusalForPerson, STOPPED_TEXT } from "../../../../packages/connect/src/contracts/operation-label";
import type { CanaryStopV1, EnclavisHostedStopV1 } from "../../../../packages/connect/src/contracts/types";

import { listed } from "../data/say";
import { MAC, THIS_MAC } from "../data/platform";

const SAID: Record<string, string> = {
  invalid_confirmation: "Connect no longer holds this plan, so nothing changed. Plan again.",
  owner_denied: "You turned this down, so nothing changed.",
  revoke_unconfirmed: `Connect removed this sign in from ${THIS_MAC}, but the provider did not confirm it ended. The provider may still hold the grant, so end it in your account settings there.`,
  plan_expired: "This plan ran out before it was confirmed, so nothing changed. Plan again.",
  generation_conflict: "This changed after it was planned, so nothing changed. Plan again.",
  verification_failed: "Connect could not reach it. Check the address and that it is running, then try again.",
  source_refused: "Connect read this source but cannot connect it, so it changed nothing.",
  provider_denied: "The sign in was turned down in your browser, so nothing changed. Try again.",
  exchange_failed: "The provider did not finish the sign in, so nothing changed. Try again.",
  expired: "The sign in ran out before it was done. Try again.",
  invalid_callback: "Your browser sent back a sign in Connect could not use. Try again.",
  credential_rejected: "The provider did not accept that key or sign in. Check it, then try again.",
  apply_failed: `Connect could not finish the change on ${THIS_MAC}. Try again. If it fails again, restart Connect first.`,
  unknown_action: "This build of Connect does not know how to do that. Update Connect, then try again.",
  hold_ended: "That removal already happened, so there is nothing to undo.",
  removal_refused: "Connect could not remove that, so nothing changed. It may already be gone. Reopen the list to check.",
  unsupported_in_c0: "This version of Connect cannot do that yet. Check for a Connect update, then try again.",
  local_stdio_transport_not_supported: `It runs as a program on ${THIS_MAC}, so Connect does not add it from this list. To use it, open Connections and add it manually with the command that starts it.`,
  cli_surface_not_reviewable: "It is a command line tool, so Connect does not add it from this list. To use it, open Connections and add it manually with the command that starts it.",
  preset_address_requires_query_or_fragment: "Its address carries extra settings, so Connect does not add it from this list. To use it, open Connections and add it manually with its address.",
  missing_source_url: "Its maker gives no address Connect can use, so Connect cannot add it.",
  invalid_command: "Connect could not accept this, because part of it is missing, too long or in the wrong form. Check what you entered, then try again.",
  conflict: "Something else is changing this. Wait a moment, then try again.",
  leftover_connect_lines: "This harness's settings still hold lines from an older Connect, and Connect cannot safely tell them from your own. Open the harness's settings file, delete the Enclavis Connect lines, then try again.",
  agent_version_unproved: "Connect has not been tested with this version of the harness, so it changed nothing.",
  agent_settings_too_large: "The harness's settings file is too large for Connect to keep a full copy to put back, so it changed nothing. Make the file smaller, then try again.",
  agent_settings_conflict: "The harness's settings hold something Connect would have to replace, so it changed nothing. Open the file named below, take out that setting or fix the file, then try again.",
  platform_not_supported: "Connect cannot install this harness on this kind of computer. Install it from its maker's site, then attach it here.",
  sign_in_unavailable: "Connect could not set up the sign in, so nothing changed.",
  already_connected: `This plan already has a sign in on ${THIS_MAC}. To use another account, open the provider in Models and choose Sign in again.`,
  not_authorized: `You are not signed in to Enclavis on ${THIS_MAC}, so Connect cannot change Enclavis. Sign in from Account, then try again.`,
  source_changed: "It changed while you were looking. Start again.",
  model_selection_required: "Turn on a model first. Open Models and turn on at least one, then try again.",
  model_disabled: "This model is turned off in Models, so Connect did not send the call. Turn it on in Models, or have the harness use another model.",
  model_not_configured: "This harness has no model to use yet. Open Models and add one, then try again.",
  tools_not_configured: "Add a tool first. Open Connections and add the app or service it should use.",
  tools_not_eligible: "Connect could not find a tool it can safely try without details from you, so it cannot test this harness. Add a tool that runs without any details, then try again.",
  pane_window_opening: "The pane window is still opening.",
  herdr_not_installed: "The Harness Orchestration Pane is not installed. Install it from the Connect app to use it.",
  herdr_incompatible: "This Harness Orchestration Pane does not work with Connect. Install it again from Connect.",
  herdr_protocol_unsupported: "This Harness Orchestration Pane does not work with Connect. Install it again from Connect.",
  herdr_update_available: "A Harness Orchestration Pane update is ready. Update it from the Connect app.",
  opencode_integration_not_settled: "OpenCode's Harness Orchestration Pane setup did not come out as Connect expects.",
  herdr_integration_install_failed: "Herdr stopped before it finished setting up OpenCode for the Harness Orchestration Pane.",
  opencode_profile_not_canonical: "Connect only repairs an OpenCode settings folder that is a plain folder in its usual place.",
  opencode_attachment_changed: "OpenCode's attachment changed while Connect was repairing it.",
  herdr_update_failed: "Connect could not finish this Harness Orchestration Pane change.",
  herdr_update_in_progress: "Another Harness Orchestration Pane change is running. Try again when it finishes.",
  herdr_observed_bytes_changed: `The Harness Orchestration Pane on ${THIS_MAC} changed while you were looking. Start again.`,
  herdr_manifest_unavailable: `Connect could not reach herdr.dev to check the Harness Orchestration Pane release. Check that ${THIS_MAC} is online, then try again.`,
  herdr_already_current: "The Harness Orchestration Pane is already up to date and set up.",
  herdr_platform_asset_unavailable: MAC ? "There is no Harness Orchestration Pane release for this kind of Mac yet." : "There is no Harness Orchestration Pane release for this computer yet.",
  herdr_update_not_yet_settled: "The Harness Orchestration Pane is still finishing its update. Wait a moment, then refresh.",
  herdr_server_handoff_not_settled: "The Harness Orchestration Pane window is still moving to the new version. Wait a moment, then refresh.",
  invalid_or_expired_update_plan: "This plan ran out or Connect no longer holds it, so nothing changed. Plan again.",
  owner_unavailable: "Part of Connect is not answering, so it cannot do this now. Wait a moment, then try again. If it stays, restart Connect.",
  stale_projection: "Connect is catching up. This clears on its own.",
  recovery: "Connect is recovering after it stopped. Wait a moment. This clears on its own.",
  source_unavailable: "A connection is not answering, so its tools are paused. Connect keeps trying it, and its tools come back once it answers. Open it to see what to check.",
  verification_required: "A connection is not answering, so its tools are paused. Connect keeps trying it, and its tools come back once it answers. Open it to see what to check.",
  partial_catalogue: "Some models are still loading. They appear on their own when their provider answers.",
  authority_unavailable: "Enclavis is not answering, so its models and tools are paused. Connect tries again on its own.",
  agent_unavailable: "A harness is not answering. Open Harnesses to see which one, then repair it.",
  not_stored: "Not saved",
  not_verified: "Not checked yet",
  malformed: "Not readable",
  invalid_request: "The tool call was not valid, so the tool did not run. The harness can ask again with different input.",
  stale_address: "The tool moved. Ask again.",
  dispatch_failed: "The tool did not answer, so nothing came back. Check its connection in Connections, then ask again.",
  permission_denied: "This harness's access does not allow that tool. Change its access on the harness page to allow it.",
  policy_changed: "The access rules changed before it ran, so it did not run. Ask again to run it under the new rules.",
  cancelled: "It was cancelled before it finished. Ask again to run it.",
  process_crash: "Connect stopped while this was running. Check whether it finished before you run it again.",
  connection_lost: "The connection dropped before an answer came back. Check whether it finished before you run it again.",
  provider_timeout: "No answer came back in time. Check whether it finished before you run it again.",
  model_canary_failed: "In a test, the harness did not reach the model through Connect, so Connect undid the change. Check that the model answers in Models, then attach again.",
  mcp_canary_failed: "In a test, the harness did not reach its tools through Connect, so Connect undid the change. Check that the tool answers in Connections, then attach again.",
  packages_unavailable: "Packages are not ready in Connect yet, so this was not imported. Restart Connect, then import it again.",
  import_failed: "Connect could not import it. Try again. If it fails again, restart Connect first.",
  unsupported_host: `Only the Connect app can do that, not a browser. Open the Connect app on ${THIS_MAC} and do it there.`,
  approval_needs_touch_id: "Nothing changed: press it again, then confirm it is you with Touch ID or your password.",
  approval_changed: "Connect could not save this answer. Check whether the request is still waiting before you answer again.",
  approval_unconfirmed: "Connect could not confirm your answer. Check Activity to see whether the tool ran before you try again.",
  connect_window_required: `Answer this in the Connect app on ${THIS_MAC}. Only you can answer it there.`,
  connect_window_required_link: "Nothing changed. This tab can only look now.",
  connect_window_required_ask: `Nothing changed. Only you can allow this, in the Connect app on ${THIS_MAC}.`,
  control_api_on: "The API port is already on. Refresh to see it.",
  control_api_off: "The API port is off. Turn it on first.",
  control_api_unavailable: "The API port is not ready in Connect yet. Restart Connect, then try again.",
  lan_dashboard_on: "The dashboard is already on for your network. Refresh to see it.",
  lan_dashboard_off: "The dashboard is off for your network. Turn it on first.",
  lan_dashboard_unavailable: "The dashboard for your network is not ready in Connect yet. Restart Connect, then try again.",
  lan_no_private_address: "This machine has no address on a home or office network, so other devices cannot reach it. Join one, then try again.",
  lan_device_not_found: "That device is already removed. Refresh to see the list.",
  pairing_required: "This device is not paired with Connect yet. Type the pairing code from the Connect window.",
  connect_local_only: "Do this on the computer that runs Connect. From another device you can look, answer approvals and take things away, but not add them.",
  pairing_code_wrong: "That code is wrong or has run out. Check the code in the Connect window, then try again.",
  pairing_wait: "That was too many wrong codes. Wait a while, then try again.",
  local_user_required: `Connect only lets the person using ${THIS_MAC} do this. Open Connect on ${THIS_MAC}, then try again.`,
  catalogue_unavailable: "The list Connect reads from is not answering, so Connect cannot show it now. Try again in a moment.",
  connection_not_found: "Connect could not find that connection. It may have been removed. Refresh, then try again.",
  not_found: "Connect could not find that. It may have been removed. Refresh, then try again.",
  herdr_unavailable: `The Harness Orchestration Pane is not ready on ${THIS_MAC}. Install or repair it from the Connect app, then try again.`,
  enclavis_unreachable: `Enclavis did not answer, or sent something Connect could not use. Check that ${THIS_MAC} is online, then try again in a moment.`,
  enclavis_signing_out:"Connect is signing you out of Enclavis. Wait a moment, then try again.",
  both_canaries_failed: "In a test, the harness did not reach the model or its tools through Connect, so Connect undid the change. Check them in Models and Connections, then attach again.",
};

const STOPPED: Record<CanaryStopV1, (what: string) => string> = {
  runtime_missing: (what) => `Connect could not start the test, because part of Connect is missing, so the ${what} was never called. Connect undid the change. Install Connect again, then attach again.`,
  setup_failed: (what) => `Connect could not prepare the test, so the ${what} was never called. Connect undid the change. Try again. If it happens again, restart Connect.`,
  harness_wont_start: (what) => `The harness would not open for the test, so the ${what} was never called. Connect undid the change. Open the harness once on its own to check that it works, then attach again.`,
};
const isStop = (value: unknown): value is CanaryStopV1 => typeof value === "string" && value in STOPPED;

/** An attach Connect undid after its test. When the test stopped before the harness ran, say what stopped it; otherwise say which part did not answer. */
export const rolledBack = (reason: string | undefined, stop: { readonly model?: unknown; readonly tool?: unknown } | undefined): string => {
  if (isStop(stop?.model)) return STOPPED[stop.model]("model");
  if (isStop(stop?.tool)) return STOPPED[stop.tool]("tool");
  return plain(reason);
};

/** What a device on the local network sees in place of something only the computer that runs Connect may read. That computer may be a Mac, Windows or Linux, and the device names none of them. */
export const ON_HOST_ONLY = "Open Connect on the computer that runs it to see this.";
/** Only the Connect app can do this, never this page. `why` says what and why; this adds the fix. */
export const inApp = (why: string): string => `${why} Open the Connect app on ${THIS_MAC} and do it there.`;

/** A request the service turned down, said plainly even when the code is new. */
/** macOS did not confirm the owner for a yes: name the control that sent it. */
export const confirmAgain = (name: string | undefined): string => name ? `Nothing changed: press “${name}” again, then confirm it is you with Touch ID or your password.` : refused("approval_needs_touch_id");

export const refused = (code: string): string => SAID[code] ?? "Connect could not complete that request and did not say why. Try again. If it happens again, restart Connect.";

/** A reason code from the service, said as a person would say it. */
export const plain = (reason: string | undefined | null): string => {
  if (!reason) return "Connect did not say what went wrong. Try again. If it happens again, open Diagnostics.";
  /* A code Connect has no words for is never shown as it is. */
  return SAID[reason] ?? (/^[a-z0-9_.:-]+$/i.test(reason) ? "Connect could not do that and did not say why. Try again. If it happens again, open Diagnostics." : reason);
};

/** A failed tool call in the person's words, the same on every surface that shows one: a harness that took its call back says so,
 *  a refusal names what the person gave the harness, a built tool's own thrown error is its sentence, and any other failure says its reason plainly. */
export const failureForPerson = (failure: { readonly reason: string; readonly message: string }, who: { readonly agent: string; readonly account: string; readonly tool: string }, scheduled = false): string => {
  const { message } = failure;
  if (message === HARNESS_STOPPED_TEXT || message === HARNESS_LEFT_TEXT) return message;
  if (message.startsWith(STOPPED_TEXT)) return message.replace(STOPPED_TEXT, "You stopped this run.");
  const said = /^Uncaught:?\s*(.+)$/s.exec(message)?.[1]?.trim();
  return refusalForPerson(message, who)?.text
    ?? (said ? `${said[0]!.toUpperCase()}${said.slice(1)}${/[.!?]$/.test(said) ? "" : "."}${scheduled ? " Try Run now when it is ready." : ""}` : plain(failure.reason));
};

/** A turned down plan said plainly. A Package plan detail already says what to fix, so it stands alone; other details add to the reason. */
export const planRefusal = (reason: string, detail: string | undefined, packagePlan: boolean): string => {
  if (detail === undefined || detail.length === 0) return plain(reason);
  return packagePlan ? detail : `${plain(reason)} ${detail}`;
};

/** Enclavis turned down agents from this Mac. The code stays out of sight; the words say what to do. */
export const refusalSays = (code: string, names: string[] = []): { readonly title: string; readonly body: string } => {
  const them = names.length === 1 ? "it" : "them";
  return code === "hosted_grant_required"
  ? { title: `${names.length > 0 ? listed(names) : "Your harnesses"} cannot use Enclavis yet`, body: `Allow ${them} to use your Enclavis models and tools. Everything else on ${THIS_MAC} keeps working.` }
  : { title: `Enclavis turned down a harness from ${THIS_MAC}`, body: `Select Try again. If it happens again, ask your Enclavis admin. Everything on ${THIS_MAC} keeps working.` };
};

export const hostedStopSays = (stop: EnclavisHostedStopV1): { readonly title: string; readonly body: string } => ({
  title: "Enclavis still lets a detached harness in",
  body: stop === "waiting" ? "Approve the stop in Enclavis to end it." : "Enclavis turned down the stop. Connect asks again when it reconnects. If it stays, ask your Enclavis admin.",
});
