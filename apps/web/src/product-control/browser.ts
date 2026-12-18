import { useSyncExternalStore } from "react";
import { toast } from "sonner";

import type { BrowserStatusV1 } from "../../../../packages/connect/src/contracts/browser-setup";
import type { Field, Thing, World } from "../data/types";
import { ControlTransportFailure, createControlTransport, onLan } from "./transport";

/* Where the Browser connection stands, read once for the whole page: the
   setup row and the Connected row are one Browser, so they read one answer. */
export const BROWSER_WORD: Record<BrowserStatusV1["state"], string> = {
  not_set_up: "Not set up", setting_up: "Setting up", enable: "One step left", pairing: "Pairing",
  connected: "Ready", offline: "Offline", unavailable: "Needs attention",
};
export const BROWSER_TONE: Record<BrowserStatusV1["state"], string> = {
  not_set_up: " off", setting_up: " idle", enable: " warn", pairing: " idle", connected: "", offline: " off", unavailable: " warn",
};
const settling = new Set<BrowserStatusV1["state"]>(["setting_up", "enable", "pairing"]);

export const browserLine = (status: BrowserStatusV1): string => {
  if (status.problem) return `${status.problem.reason}. ${status.problem.cause}. ${status.problem.fix}.`;
  if (status.state === "enable") return `Quit ${status.browser} and open it again. Then choose Enable extension.`;
  if (status.state === "not_set_up") return status.browsers.join(", ");
  return status.browser ?? "";
};

let held: BrowserStatusV1 | null = null;
let timer: ReturnType<typeof setTimeout> | undefined;
const heard = new Set<() => void>();
let transport: ReturnType<typeof createControlTransport> | undefined;
let revision = 0;

/** Asks Connect, then every reader shows the answer at once. */
export const askBrowser = async (actionId: string, operation: "query" | "commit" = "query", input: Record<string, string | null> = {}): Promise<void> => {
  const before = ++revision;
  try {
    const next = await (transport ??= createControlTransport()).action<BrowserStatusV1>({ schema: "connect.control.v1", actionId, operation, input });
    if (operation === "query" && before !== revision) return;
    held = next;
  }
  catch (error) {
    if (operation === "query" && before !== revision) return;
    if (error instanceof ControlTransportFailure && error.proof !== undefined) return;
    if (operation === "commit") toast(error instanceof Error ? error.message : "Check Browser before trying again.");
    held = { ...held ?? { schema: "BrowserSetupStatusV1", browsers: [], setUp: false, paired: false }, state: "unavailable", problem: { reason: "Browser status is unavailable", cause: "Connect could not confirm the connection", fix: "Check Connect and try again" } };
  }
  if (operation === "commit") revision++;
  heard.forEach((tell) => tell());
};
let polling = false;
const poll = async () => {
  if (polling) return;
  polling = true;
  await askBrowser("browser.status");
  polling = false;
  if (heard.size) timer = setTimeout(() => { void poll(); }, held && settling.has(held.state) ? 2_000 : 10_000);
};
const subscribe = (tell: () => void) => {
  heard.add(tell);
  if (heard.size === 1) void poll();
  return () => { heard.delete(tell); if (!heard.size) clearTimeout(timer); };
};
const quiet = () => () => {};

/* A device on the local network may not read the Browser connection, so it does not ask. */
export const useBrowser = (on = true): BrowserStatusV1 | null => { const asks = on && !onLan(); return useSyncExternalStore(asks ? subscribe : quiet, () => (asks ? held : null)); };

/* Until the extension is paired Browser is a setup step, not a connection, so
   it is neither listed nor counted. Once paired it is one row like the others:
   the browser, where it stands, its tools by what they do, and who may use them. */
const browserRow = (row: Thing, status: BrowserStatusV1): Thing => {
  const acts = row.acts?.flatMap((area) => area.acts) ?? [];
  const reads = acts.filter((act) => act.rule === "Runs");
  const changes = acts.filter((act) => act.rule !== "Runs");
  const tone = BROWSER_TONE[status.state];
  return {
    ...row,
    mark: undefined, logo: undefined, icon: "browser",
    state: BROWSER_WORD[status.state], warn: tone === " warn", idle: tone === " idle" || tone === " off",
    meta: status.browser ?? "",
    ...(status.state === "connected" ? {} : { fix: browserLine(status) }),
    acts: [{ name: "Reads the page", acts: reads }, { name: "Changes the page", acts: changes }],
    fields: [
      ["Browser", status.browser ?? ""],
      ...row.fields.flatMap((field): Field[] => field[0] === "Actions" ? [["Actions", `${reads.length} read the page, ${changes.length} change it`, "Manage"]] : field[0] === "Harness access" ? [field] : []),
    ],
  };
};

export const withBrowser = (world: World | undefined, status: BrowserStatusV1 | null): World | undefined => {
  if (world === undefined || !world.connections.marks.some((row) => row.browser)) return world;
  const marks = world.connections.marks.flatMap((row) => {
    if (!row.browser) return [row];
    if (!status) return [];
    // A separately added or replacement source still needs its own management controls.
    if (row.control?.connectionId !== status.connectionId) return [{ ...row, browser: undefined }];
    return status.paired && !status.removing ? [browserRow(row, status)] : [];
  });
  return { ...world, connections: { ...world.connections, marks } };
};
