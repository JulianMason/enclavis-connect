import type { Place } from "../data/places";
import type { Mood } from "../data/types";
import type { Snag } from "./types";

/* ==================== the ways a check ends badly ====================
   Every one of these is a real morning: a key that was revoked while you
   were away, a laptop that woke up before the network did, an Ollama that is
   installed and not running, a place you are entitled to that has nothing on
   it yet, a card that stopped paying at the end of the month.

   They are written here rather than made up at the moment of failure, for the
   same reason the stages are written down: a state nobody has put words to is
   a state nobody has designed. Each says what happened, what it costs, the
   engineering behind it if you ask, and the one thing to do.

   None of them says "something went wrong". Connect knows which thing. */

/** Where a check was pointed, said the way a person would say it. */
const at = (p: Place, address?: string): string => (p.open ? address || "that address" : p.name);

export const snagFor = (mood: Mood | undefined, p: Place, address?: string): Snag | null => {
  const name = at(p, address);
  const host = address || p.address || name;
  switch (mood) {
    /* The key was typed correctly and the provider still said no. Almost
       always a key that was rolled or revoked somewhere else. */
    case "rejected":
      return {
        say: p.plan && !p.noKey ? `${name} did not accept that` : `${name} did not accept that key`,
        why: "Nothing was kept. Connect holds no key it cannot use.",
        tech: `HTTP 401 from ${host} · invalid_api_key`,
        fix: "Try another key",
      };
    /* Nothing answered at all. This is the network, or the provider, and
       Connect cannot tell which, so it does not pretend to. */
    case "unreachable":
      return {
        say: `Cannot reach ${name}`,
        why: "This is that address or the way to it, not anything you typed.",
        tech: `No answer from ${host} after 10 seconds`,
        fix: "Try again",
      };
    /* The local one. The address is right and nothing is listening on it,
       which nearly always means the runtime is installed and not started. */
    case "silent":
      return {
        say: `Nothing is answering at ${host}`,
        why: `${p.name} may not be running. Starting it is enough.`,
        tech: `Connection refused · ${host}`,
        fix: "Check it again",
      };
    /* The way in worked. There is simply nothing behind it yet. */
    case "empty":
      return {
        say: `${name} answered, and has no models on it`,
        why: "The way in works. There is nothing yet for your harnesses to reach for.",
        tech: `200 from ${host} · 0 models listed`,
        fix: "Try another key",
        on: "Add it anyway",
      };
    /* Paid for, spent. The models are there and nothing can run against
       them, which is a different sentence from "it does not work". */
    case "limited":
      return {
        say: `${name} has nothing left this month`,
        why: "The models are there. Nothing will run on this key until the quota resets.",
        tech: `HTTP 429 from ${host} · quota exhausted, resets 1 September`,
        fix: "Try another key",
        on: "Add it anyway",
      };
    default:
      return null;
  }
};
