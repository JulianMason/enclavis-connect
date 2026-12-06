import type { AgentMood } from "../data/types";
import type { Snag } from "./types";
import { YOUR_MAC_UP } from "../data/platform";

/* ==================== the ways an agent goes wrong ====================

   Installing an agent is the only thing Connect does that changes the machine
   rather than a setting, so it is the one place where "something went wrong"
   would be least forgivable. Each of these names the thing that happened, what
   it costs, the engineering behind it if you ask for it, and the one way out.

   They are written here rather than made up at the moment of failure, so the
   whole set can be read in one sitting and stood in from the scenario list.
   Two of them offer a way on as well as a way out, because a check failing is
   not always a reason to stop: an agent with no model yet is still an agent
   you meant to attach. */

/** Where an install is happening, said as the thing rather than the step. */
export const agentSnagFor = (
  mood: AgentMood | undefined,
  name: string,
  at?: string,
): Snag | null => {
  const where = at || "where Connect put it";
  switch (mood) {
    /* It was here and it is not. Almost always an uninstall or a version
       manager that moved the folder out from under it. */
    case "missing":
      return {
        say: `${name} is not where Connect left it`,
        why: "Nothing has been lost. Connect will not write a config for something it cannot find.",
        tech: `No such file: ${where}`,
        fix: "Look for it again",
        on: "Install it again",
      };
    /* Here, and too old to be driven. Said as the number it needs, because
       "unsupported" on its own is a door with no handle. */
    case "old":
      return {
        say: `This copy of ${name} is too old for Connect to drive`,
        why: "It still runs on its own. Connect cannot give it your models or tools until it is updated.",
        tech: `Found ${where}, reporting an older release than the one Connect speaks to`,
        fix: "Go back",
        on: "Update it",
      };
    /* The system said no. This is a permission, not a failure, so the words
       are about who has to allow it rather than about what broke. */
    case "denied":
      return {
        say: `${YOUR_MAC_UP} would not let Connect install that`,
        why: "Nothing was written and nothing was changed. The install stopped before it started.",
        tech: `Permission denied writing to ${where}`,
        fix: "Try again",
      };
    /* The download did not match what it was promised to be. This one never
       offers a way on. */
    case "unsigned":
      return {
        say: "The download did not match its signature",
        why: "Connect threw it away rather than run it. Nothing was installed.",
        tech: `Digest mismatch on the ${name} download. Expected the published digest, got another.`,
        fix: "Try again",
      };
    /* An update that got partway and stopped. The version that was working is
       already back by the time this is read, so it offers no way on: there is
       nothing left to decide. */
    case "roll":
      return {
        say: `The new ${name} would not start`,
        why: "Connect put the version you had back. Nothing about your setup changed.",
        tech: `The new ${name} exited before it answered. The kept copy was restored.`,
        fix: "Try the update again",
      };
    /* Somebody else owns the file. Connect will not overwrite an edit it did
       not make, which is the same promise the drift repair keeps. */
    case "clash":
      return {
        say: `Something else already writes ${name}'s config`,
        why: "Connect will not overwrite a file it did not write. Nothing has been changed.",
        tech: `${where} exists and was not written by Connect.`,
        fix: "Go back",
        on: "Let Connect own it",
      };
    /* Attached, and the models are not answering. The agent is fine. */
    case "no-model":
      return {
        say: `${name} could not reach a model`,
        why: "It is installed and it has nothing to think with until this is settled.",
        tech: "The local model endpoint did not answer within 10 seconds.",
        fix: "Check it again",
        on: "Attach it anyway",
      };
    /* Attached, and the tools are not answering. */
    case "no-tool":
      return {
        say: `${name} could not reach your connections`,
        why: "It is installed and can think. It cannot touch anything outside the folder you open it in.",
        tech: "The local tool endpoint did not answer within 10 seconds.",
        fix: "Check it again",
        on: "Attach it anyway",
      };
    /* The terminal is not there. Nothing about the agent is wrong. */
    case "no-bench":
      return {
        say: "The Harness Orchestration Pane is not available",
        why: `${name} is attached and ready. There is nowhere to open it right now.`,
        tech: "The terminal host did not start. Connect will not launch a harness it cannot show you.",
        fix: "Try again",
      };
    default:
      return null;
  }
};
