import { createContext, useContext, useEffect, useMemo, useRef } from "react";
import { toast } from "sonner";

import type { ControlStatusV1, ToolScopeV1 } from "../../../../packages/connect/src/contracts/types";
import type { CommandLineV1, HarnessTokenChangeV1, HarnessTokensV1, ModelDelegationsV1 } from "../../../../packages/connect/src/contracts/built-tool-types";
import type { FeedbackNoteV1, FeedbackPreviewV1 } from "../../../../packages/connect/src/contracts/hosted-types";
import { connectFoundSignIns, type FoundSignIn } from "./found-sign-ins";
import type { HoldRequest } from "./hold";
import type { ControlTransport, LifecycleAcceptedV1 } from "./types";

/** Pause and the removals that wait for an Undo, for every screen that offers them. */
export interface Holds {
  readonly paused: boolean;
  /** Whether this item waits for its Undo, so it shows as already removed. */
  held(itemId: string): boolean;
  pause(paused: boolean): Promise<void>;
  /** Removes at once; answers Connect's reason when it did not. */
  remove(request: HoldRequest): Promise<string | undefined>;
  /** Whether sends through this connection wait for an Undo. */
  holdsSends(connectionId: string): boolean;
  setHoldsSends(connectionId: string, on: boolean): Promise<void>;
  /** Which tools of a connection a harness may use; nothing means every tool. */
  toolScope(agentId: string, connectionId: string): ToolScopeV1 | undefined;
  /** `always` names the tools this harness may call there with no card; left out, those stay as they are. */
  setToolScope(agentId: string, connectionId: string, scope: ToolScopeV1["kind"], names: readonly string[], always?: readonly string[]): Promise<boolean>;
  /** The tools of a connection this harness may always call with no card. */
  alwaysAllowed(agentId: string, connectionId: string): readonly string[];
  /** When one tool's Always allow ends, if its harness's Always allow lasts a set time. */
  alwaysAllowEnds(agentId: string, connectionId: string, operationKey: string): string | undefined;
  /** The line agents read about a connection, if the person wrote one. */
  note(connectionId: string): string;
  /** Renames a connection and sets its line for agents; answers Connect's reason when it did not. */
  rename(connectionId: string, label: string, description: string): Promise<string | undefined>;
  /** A harness's named tokens. Making one answers the token, shown once; a refusal throws with Connect's reason. */
  tokens(agentId: string): Promise<HarnessTokensV1>;
  changeTokens(change: HarnessTokenChangeV1): Promise<{ readonly token?: string }>;
  /** Live model delegations: who may use your models, which, until when, and how often they have. */
  delegations(): Promise<ModelDelegationsV1>;
  /** The port harnesses reach Connect at now, and the one it serves on from the next start. */
  harnessPort(): Promise<{ readonly now?: number; readonly next?: number }>;
  /** The control socket scripts on this Mac call. */
  controlSocket(): Promise<string | undefined>;
  /** Sets the port for the next start; answers Connect's reason when it did not. */
  setHarnessPort(port: number): Promise<string | undefined>;
  /** Whether the API port is on, and at which port. The key never comes back. */
  controlApi(): Promise<{ readonly on: boolean; readonly port?: number }>;
  /** Turns the API port on, replaces its key or turns it off. On and replace answer the new key, once. */
  changeControlApi(op: "on" | "replace" | "off"): Promise<{ readonly key?: string; readonly refused?: string }>;
  /** The dashboard on the local network: whether it is on, its addresses, the certificate fingerprint and the paired devices. */
  lan(): Promise<LanStatus>;
  /** Turns it on or off, shows a new pairing code once, or removes a device. */
  changeLan(change: { readonly op: "on" | "off" | "pair" } | { readonly op: "remove"; readonly deviceId: string }): Promise<{ readonly code?: string; readonly links?: readonly string[]; readonly refused?: string }>;
  /** The phone remote: the relay this Mac listens on, whether the remote is on, and the phones paired with it. */
  phones(): Promise<PhoneStatus>;
  /** Sets the relay, turns the remote on or off, shows a pairing link, checks the six digits, stops a pairing or removes a phone. A refusal throws with Connect's reason. */
  changePhone(change: PhoneChange): Promise<{ readonly link?: string; readonly expiresAt?: string }>;
  /** Opens an https page in the person's own browser. Throws with a plain reason when it cannot. */
  openPage(url: string): Promise<void>;
  /** The versions Connect keeps from before its updates, newest first, with when each was set aside, and the other service version it can switch to in one step. */
  updates(): Promise<{ readonly kept: readonly { readonly version: string; readonly at: string }[]; readonly other: { readonly version: string; readonly newer: boolean; readonly refused?: string } | null }>;
  /** Whether Connect updates each harness by itself, to any release from the oldest version it has proved. */
  harnessUpdates(): Promise<boolean>;
  /** Turns that on or off; answers Connect's reason when it did not. */
  setHarnessUpdates(on: boolean): Promise<string | undefined>;
  /** Switches the service to that other version; answers the reason when it did not. */
  switchVersion(version: string): Promise<string | undefined>;
  /** Whether connect and enclavis-connect are linked in ~/.local/bin, and whether the shell looks there. */
  commandLine(): Promise<CommandLineV1>;
  /** Links or removes them; answers Connect's reason when it did not. */
  changeCommandLine(op: "link" | "shell" | "remove"): Promise<string | undefined>;
  /** Where Connect sends traces and logs, and whether that came from this window or the environment. Header values never come back. */
  telemetry(): Promise<{ readonly source: "setting" | "environment" | "none"; readonly endpoint?: string; readonly headersSaved: boolean }>;
  /** Saves or clears the address; headers left out keep the saved ones. Answers Connect's reason when it did not. */
  setTelemetry(setting: { readonly endpoint: string; readonly headers?: string } | null): Promise<string | undefined>;
  /** Sends one empty batch and answers what the collector said. */
  testTelemetry(): Promise<{ readonly sent: boolean; readonly message: string }>;
  /** The diagnostics a note to Enclavis would carry, and the note itself when given, with secrets and paths taken out. */
  feedbackPreview(text?: string): Promise<FeedbackPreviewV1>;
  /** Sends the note; answers Connect's reason when it did not. */
  sendFeedback(note: FeedbackNoteV1): Promise<string | undefined>;
  /** Plan sign ins harnesses on this Mac hold that no model uses yet. */
  readonly foundSignIns: readonly FoundSignIn[];
  /** Uses one as a model source; answers Connect's reason when it did not. */
  borrowSignIn(found: FoundSignIn): Promise<string | undefined>;
}

const HoldContext = createContext<Holds | null>(null);
export const HoldProvider = HoldContext.Provider;
export const useHolds = (): Holds | null => useContext(HoldContext);

export type LanStatus = { readonly on: boolean; readonly addresses: readonly string[]; readonly fingerprint?: string; readonly devices: readonly { readonly deviceId: string; readonly name: string; readonly pairedAt: string; readonly lastSeenAt: string }[] };
export type PhoneStatus = { readonly relayUrl?: string; readonly phone: boolean; readonly devices: readonly { readonly deviceId: string; readonly name: string; readonly pairedAt: string; readonly removedAt?: string; readonly linkedAt?: string; readonly stale?: boolean; readonly enclavis?: boolean; readonly kind: "device" | "phone" | "cloud" }[]; readonly team?: TeamStatus };
/** The team cloud a browser offered, or the one this Mac trusts, with the member keys that wait for a press. */
export type TeamStatus = { readonly state: "offer"; readonly teamName: string; readonly fingerprint: string; readonly memberName: string }
  | { readonly state: "trusted"; readonly teamName: string; readonly fingerprint: string; readonly updatedAt: string; readonly stale: boolean; readonly waiting: readonly { readonly keyId: string; readonly name: string; readonly label: string }[] };
export type PhoneChange = { readonly op: "on" | "off" | "pair" | "cancel" } | { readonly op: "pair"; readonly enclavis: true } | { readonly op: "team"; readonly team: "trust" | "untrust" } | { readonly op: "team"; readonly team: "allow"; readonly keyId: string } | { readonly op: "confirm"; readonly code: string } | { readonly op: "remove"; readonly deviceId: string } | { readonly op: "relay"; readonly url: string };
const said = (error: unknown): string => error instanceof Error && error.message ? error.message : "Connect did not answer. Try again.";

/* Each held removal has one toast with its Undo, for as long as its window
   lasts. The toast reads the hold from Connect, so a window opened again in the
   middle of one shows the rest of it, and a hold that ended goes away. */
export function useHoldControl(transport: ControlTransport, status: ControlStatusV1 | null, refresh: () => Promise<void>): Holds {
  const shown = useRef(new Set<string>());
  const shownCalls = useRef(new Set<string>());
  const held = status?.held;
  const heldCalls = status?.heldCalls;
  const holding = status?.holdingSends;
  const scopes = status?.toolScopes;
  const notes = status?.connectionNotes;
  const rules = status?.approvalRules;
  const origin = status?.agent.modelOrigin;
  const found = status?.product.connections.harnessSignIns;
  /* A held send has the same toast: its Undo cancels the call before it runs. */
  useEffect(() => {
    if (heldCalls === undefined) return;
    const live = new Set(heldCalls.map((item) => item.invocationId));
    for (const id of shownCalls.current) if (!live.has(id)) { toast.dismiss(id); shownCalls.current.delete(id); }
    for (const item of heldCalls) {
      const left = Date.parse(item.runAt) - Date.now();
      if (shownCalls.current.has(item.invocationId) || left < 500) continue;
      shownCalls.current.add(item.invocationId);
      toast(`${item.label} is on hold`, {
        id: item.invocationId,
        duration: left,
        action: {
          label: "Undo",
          onClick: () => void transport.action({ schema: "connect.control.v1", actionId: "calls.undo", operation: "commit", input: { invocationId: item.invocationId } })
            .catch((error: unknown) => { toast(said(error)); })
            .finally(() => void refresh()),
        },
      });
    }
  }, [heldCalls, refresh, transport]);
  useEffect(() => {
    if (held === undefined) return;
    const live = new Set(held.map((item) => item.holdId));
    for (const id of shown.current) if (!live.has(id)) { toast.dismiss(id); shown.current.delete(id); }
    for (const item of held) {
      const left = Date.parse(item.purgeAt) - Date.now();
      if (shown.current.has(item.holdId) || left < 500) continue;
      shown.current.add(item.holdId);
      toast(item.kind === "approval_rule" ? `Stopped: ${item.label}` : `${item.label} ${item.kind === "harness" ? "detached" : "removed"}`, {
        id: item.holdId,
        duration: left,
        action: {
          label: "Undo",
          onClick: () => void transport.action({ schema: "connect.control.v1", actionId: "removals.undo", operation: "commit", input: { holdId: item.holdId } })
            .catch((error: unknown) => { toast(said(error)); })
            .finally(() => void refresh()),
        },
      });
    }
  }, [held, refresh, transport]);
  return useMemo(() => ({
    paused: status?.paused === true,
    held: (itemId) => held?.some((item) => item.itemId === itemId) === true,
    pause: async (paused) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "product.pause", operation: "commit", input: { paused } }); }
      catch (error) { toast(said(error)); }
      finally { await refresh(); }
    },
    remove: async (request) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "removals.hold", operation: "commit", input: { ...request } }); return undefined; }
      catch (error) { return said(error); }
      finally { await refresh(); }
    },
    holdsSends: (connectionId) => holding?.includes(connectionId) === true,
    setHoldsSends: async (connectionId, on) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "connections.hold_sends", operation: "commit", input: { connectionId, on } }); }
      catch (error) { toast(said(error)); }
      finally { await refresh(); }
    },
    toolScope: (agentId, connectionId) => scopes?.find((scope) => scope.agentId === agentId && scope.connectionId === connectionId),
    setToolScope: async (agentId, connectionId, scope, names, always) => {
      try {
        const result = await transport.action({ schema: "connect.control.v1", actionId: "connections.tool_scope", operation: "commit", input: { agentId, connectionId, scope, names: [...names], ...(always === undefined ? {} : { always: [...always] }) } });
        const receipt = result as Record<string, unknown> | undefined;
        if (receipt?.schema !== "ToolScopeV1" || receipt.agentId !== agentId || receipt.connectionId !== connectionId || receipt.scope !== scope ||
          JSON.stringify(receipt.names) !== JSON.stringify(names) || JSON.stringify(receipt.always) !== JSON.stringify(always)) throw new Error("Connect could not confirm the tool selection.");
        return true;
      }
      catch (error) { toast(said(error)); return false; }
      finally { await refresh(); }
    },
    alwaysAllowed: (agentId, connectionId) => rules?.filter((rule) => rule.agentId === agentId && rule.connectionId === connectionId).map((rule) => rule.operationKey) ?? [],
    alwaysAllowEnds: (agentId, connectionId, operationKey) => rules?.find((rule) => rule.agentId === agentId && rule.connectionId === connectionId && rule.operationKey === operationKey)?.endsAt,
    note: (connectionId) => notes?.find((item) => item.connectionId === connectionId)?.description ?? "",
    rename: async (connectionId, label, description) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "connections.rename", operation: "commit", input: { connectionId, label, description } }); return undefined; }
      catch (error) { return said(error); }
      finally { await refresh(); }
    },
    tokens: async (agentId) => transport.action<HarnessTokensV1>({ schema: "connect.control.v1", actionId: "tokens.read", operation: "query", input: { agentId } }),
    changeTokens: async (change) => transport.action<{ token?: string }>({ schema: "connect.control.v1", actionId: "tokens.change", operation: "commit", input: { ...change } }),
    delegations: async () => transport.action<ModelDelegationsV1>({ schema: "connect.control.v1", actionId: "tokens.read", operation: "query", input: { agentId: "delegation" } }),
    harnessPort: async () => {
      const network = await transport.action<{ harnessPort?: number }>({ schema: "connect.control.v1", actionId: "product.network", operation: "query", input: {} });
      const now = origin ? Number(new URL(origin).port) || undefined : undefined;
      return { ...(now === undefined ? {} : { now }), ...(network.harnessPort === undefined ? {} : { next: network.harnessPort }) };
    },
    controlSocket: async () => (await transport.action<{ controlSocket?: string }>({ schema: "connect.control.v1", actionId: "product.network", operation: "query", input: {} })).controlSocket,
    setHarnessPort: async (port) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "product.network", operation: "commit", input: { port } }); return undefined; }
      catch (error) { return said(error); }
    },
    controlApi: async () => transport.action({ schema: "connect.control.v1", actionId: "product.api", operation: "query", input: {} }),
    changeControlApi: async (op) => {
      try { return await transport.action<{ key?: string }>({ schema: "connect.control.v1", actionId: "product.api", operation: "commit", input: { op } }); }
      catch (error) { return { refused: said(error) }; }
    },
    lan: async () => transport.action({ schema: "connect.control.v1", actionId: "product.lan", operation: "query", input: {} }),
    changeLan: async (change) => {
      try { return await transport.action<{ code?: string; links?: readonly string[] }>({ schema: "connect.control.v1", actionId: "product.lan", operation: "commit", input: { ...change } }); }
      catch (error) { return { refused: said(error) }; }
    },
    phones: async () => transport.action({ schema: "connect.control.v1", actionId: "devices.read", operation: "query", input: {} }),
    changePhone: async (change) => transport.action({ schema: "connect.control.v1", operation: "commit", ...change.op === "team" ? { actionId: "devices.team", input: change.team === "allow" ? { op: "allow", keyId: change.keyId } : { op: change.team } } : change.op === "remove" ? { actionId: "devices.remove", input: { deviceId: change.deviceId } } : change.op === "relay" ? { actionId: "devices.relay", input: { url: change.url } } : { actionId: "devices.phone", input: { ...change } } }),
    openPage: async (url) => { await transport.openAuthorization(url); },
    updates: async () => transport.action({ schema: "connect.control.v1", actionId: "product.update", operation: "query", input: {} }),
    harnessUpdates: async () => (await transport.action<{ on: boolean }>({ schema: "connect.control.v1", actionId: "product.harness_updates", operation: "query", input: {} })).on,
    setHarnessUpdates: async (on) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "product.harness_updates", operation: "commit", input: { on } }); return undefined; }
      catch (error) { return said(error); }
    },
    switchVersion: async (version) => {
      try {
        if (!transport.service) return "Switch service versions in the Connect window.";
        const answer = await transport.action<LifecycleAcceptedV1>({ schema: "connect.control.v1", actionId: "product.lifecycle", operation: "commit", input: { action: "rollback", version } });
        if (answer.schema !== "LifecycleAcceptedV1" || answer.action !== "rollback" || answer.status === "failed" || answer.terminal !== "ready") return `Connect could not confirm the switch to ${version}. Check the saved versions.`;
        const actual = (await transport.status()).product.daemon.diagnostics.version;
        return actual === version ? undefined : `The service is running ${actual}. Check the saved versions before switching to ${version}.`;
      }
      catch (error) { return said(error); }
    },
    commandLine: async () => transport.action<CommandLineV1>({ schema: "connect.control.v1", actionId: "product.command_line", operation: "query", input: {} }),
    changeCommandLine: async (op) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "product.command_line", operation: "commit", input: { op } }); return undefined; }
      catch (error) { return said(error); }
    },
    telemetry: async () => transport.action({ schema: "connect.control.v1", actionId: "product.telemetry", operation: "query", input: {} }),
    setTelemetry: async (setting) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "product.telemetry", operation: "commit", input: { setting } }); return undefined; }
      catch (error) { return said(error); }
    },
    testTelemetry: async () => {
      try { return await transport.action({ schema: "connect.control.v1", actionId: "product.telemetry", operation: "commit", input: { test: true } }); }
      catch (error) { return { sent: false, message: said(error) }; }
    },
    feedbackPreview: async (text) => transport.action<FeedbackPreviewV1>({ schema: "connect.control.v1", actionId: "feedback.preview", operation: "query", input: text ? { text } : {} }),
    sendFeedback: async (note) => {
      try { await transport.action({ schema: "connect.control.v1", actionId: "feedback.send", operation: "commit", input: { ...note } }); return undefined; }
      catch (error) { return said(error); }
    },
    foundSignIns: found ?? [],
    borrowSignIn: async (item) => {
      try { return (await connectFoundSignIns(transport, [item])).get(item.source); }
      finally { await refresh(); }
    },
  }), [status?.paused, held, holding, scopes, notes, rules, origin, found, refresh, transport]);
}
