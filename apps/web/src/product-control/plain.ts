import { listed } from "../data/say";

const SAID: Record<string, string> = {
  invalid_confirmation: "The confirmation did not match. Try again.",
  owner_denied: "You turned this down, so nothing changed.",
  plan_expired: "This change waited too long. Start it again.",
  generation_conflict: "Something changed while you were looking. Start again.",
  verification_failed: "Connect could not reach it. Check the address and that it is running, then try again.",
  credential_rejected: "The provider did not accept that key or sign in. Check it, then try again.",
  apply_failed: "Connect could not save the change. Try again.",
  unsupported_in_c0: "This Mac cannot do that yet.",
  invalid_command: "Connect did not understand that request.",
  conflict: "Something else is changing this. Wait a moment, then try again.",
  already_connected: "This plan already has a sign in on this Mac. To use another account, open it in Connections and choose Sign in again.",
  not_authorized: "You are not allowed to make this change.",
  source_changed: "It changed while you were looking. Start again.",
  model_selection_required: "Choose a starting model first. Open Models and pick Use for agents on one.",
  model_not_configured: "Add a model first.",
  tools_not_configured: "Add a tool first. Open Connections and add the app or service it should use.",
  tools_not_eligible: "Connect could not find a tool it can safely try without details from you, so it cannot test this agent. Add a tool that runs without any details, then try again.",
  herdr_not_installed: "The Workbench is not installed.",
  herdr_incompatible: "This version of the Workbench does not work with Connect.",
  herdr_protocol_unsupported: "This version of the Workbench does not work with Connect.",
  herdr_update_available: "A Workbench update is ready.",
  herdr_integration_unavailable: "The Workbench needs a repair.",
  owner_unavailable: "The Connect service is not answering.",
  stale_projection: "Connect is catching up. This clears on its own.",
  recovery: "Connect is recovering from a stop.",
  source_unavailable: "A connection is not answering.",
  verification_required: "A connection needs you to sign in again.",
  partial_catalogue: "Some models are still loading.",
  authority_unavailable: "Your Enclavis account is not answering.",
  agent_unavailable: "An agent is not answering.",
  not_stored: "Not saved",
  not_verified: "Not checked yet",
  malformed: "Not readable",
  invalid_request: "The request was not valid.",
  stale_address: "The tool moved. Ask again.",
  dispatch_failed: "The tool did not answer.",
  permission_denied: "That is not allowed.",
  policy_changed: "The rules changed before it ran.",
  cancelled: "It was cancelled.",
  process_crash: "Connect stopped while this was running. Check whether it finished before you run it again.",
  connection_lost: "The connection dropped before an answer came back. Check whether it finished before you run it again.",
  provider_timeout: "No answer came back in time. Check whether it finished before you run it again.",
  model_canary_failed: "The model did not answer a test call, so the change was undone.",
  mcp_canary_failed: "The tools did not answer a test call, so the change was undone.",
  both_canaries_failed: "The model and tools did not answer a test call, so the change was undone.",
};

/** A reason code from the service, said as a person would say it. */
export const plain = (reason: string | undefined | null): string => {
  if (!reason) return "Something went wrong. Try again.";
  return SAID[reason] ?? `${reason.charAt(0).toUpperCase()}${reason.slice(1).replaceAll("_", " ")}.`;
};

/** Enclavis turned down agents from this Mac. The code stays out of sight; the words say what to do. */
export const refusalSays = (code: string, names: string[] = []): { readonly title: string; readonly body: string } => {
  const them = names.length === 1 ? "it" : "them";
  return code === "hosted_grant_required"
  ? { title: `${names.length > 0 ? listed(names) : "Your agents"} cannot use Enclavis yet`, body: `Your Enclavis models and tools stay off for ${them} until you allow ${them} in Enclavis. Everything else on this Mac and your room answers keep working.` }
  : { title: "Enclavis turned down an agent from this Mac", body: "Select Try again. If it happens again, ask your Enclavis admin. Everything on this Mac keeps working." };
};
