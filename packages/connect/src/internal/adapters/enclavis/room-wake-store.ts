import { randomBytes, randomUUID } from "node:crypto";
import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { RoomWakeOutcomeV1 } from "@enclavis/connect-sdk/contracts";
import type { RoomWakeProcessV1 } from "../../../agent-access/channel-wake.js";
import type { EnclavisRoomWakeLandingV1, EnclavisRoomWakeV1 } from "../../../contracts/types.js";
import type { RoomWakeDecideStoredV1 } from "./room-wake-decide.js";
import { readLevels, roomWakeStateVersion, type RoomWakeAgentLevelsV1 } from "./room-wake-levels.js";
import type { RoomWakeCheckoutV1, RoomWakeProposalV1 } from "./room-wake-project.js";
import type { Delivery } from "./room-wake-publish.js";

export type WakeRecord = Omit<EnclavisRoomWakeV1, "status" | "requestedBy"> & { readonly wakeId: string; readonly agentKey: string; readonly requestedBy?: string; readonly requesterAccount?: string; readonly status: EnclavisRoomWakeV1["status"] | "skipped"; readonly process?: RoomWakeProcessV1; readonly checkout?: RoomWakeCheckoutV1; readonly pendingProposal?: PendingProposal; readonly abandonedLanding?: Effect };
export type Outcome = Pick<RoomWakeOutcomeV1, "wakeId" | "decision" | "filesChanged"> & { readonly attempts: number; readonly queuedAt?: string };
export type RoomBase = Pick<RoomWakeProposalV1, "branch" | "resultCommit"> & {
  readonly previous?: RoomBase; readonly accepted?: Origin;
  delivery?: Delivery;
};
export type ProjectLink = { readonly name: string; readonly folder: string; readonly generation?: string; readonly bases?: Record<string, RoomBase> };
export type PendingProposal = RoomWakeProposalV1 & { readonly origin?: { readonly roomKey?: string; readonly principal: string; readonly folder: string; readonly generation?: string; readonly prior?: string; readonly ref?: string; readonly fingerprint?: string; readonly draft?: EnclavisRoomWakeLandingV1 } };
export type Origin = NonNullable<PendingProposal["origin"]>;
export type Effect = { origin: Origin; parent?: string; tree?: string } & (
  { kind: "accept"; item: PendingProposal } | { kind: "land"; item: EnclavisRoomWakeLandingV1 } | { kind: "undo"; item: EnclavisRoomWakeLandingV1 }
);

/** Room wake's one state file: read once at start, then replaced whole and synced on every save. After a failed save every later save refuses. */
export const openRoomWakeStore = (root: string) => {
  const statePath = join(root, "state.json");
  const state: { enabled: Record<string, boolean>; levels: Record<string, RoomWakeAgentLevelsV1>; links: Record<string, ProjectLink>; proposals: PendingProposal[]; wakes: WakeRecord[]; outcomes: Outcome[]; landings: EnclavisRoomWakeLandingV1[]; decides: RoomWakeDecideStoredV1[]; effects: Record<string, Effect>; origins: Record<string, Origin> } = (() => {
    const map = <T>(value: unknown): Record<string, T> => typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, T> : {};
    const list = <T>(value: unknown): T[] => Array.isArray(value) ? value as T[] : [];
    if (!existsSync(statePath)) return { enabled: {}, levels: {}, links: {}, proposals: [], wakes: [], outcomes: [], landings: [], decides: [], effects: {}, origins: {} };
    const value = JSON.parse(readFileSync(statePath, "utf8")) as Record<string, unknown>;
    return { enabled: map(value.enabled), levels: readLevels(value), links: map(value.links), proposals: list(value.proposals), wakes: list(value.wakes), outcomes: list(value.outcomes), landings: list(value.landings), decides: list(value.decides), effects: map(value.effects), origins: map(value.origins) };
  })();
  let storageFailed = false;
  const save = (): void => {
    if (storageFailed) throw new Error("Room wake storage needs recovery");
    const temporary = `${statePath}.${randomBytes(12).toString("hex")}.tmp`;
    try {
      mkdirSync(root, { recursive: true, mode: 0o700 });
      writeFileSync(temporary, JSON.stringify({ version: roomWakeStateVersion, ...state }), { mode: 0o600, flag: "wx", flush: true });
      renameSync(temporary, statePath);
      const dir = openSync(root, "r");
      try { fsyncSync(dir); } finally { closeSync(dir); }
    } catch (error) { storageFailed = true; rmSync(temporary, { force: true }); throw error; }
  };
  // Only new work inherits the link generation. Never rewrite a saved effect's authority.
  const legacy = Object.entries(state.links).filter(([, link]) => link.generation === undefined);
  for (const [id, link] of legacy) state.links[id] = { ...link, generation: randomUUID() };
  if (legacy.length) save();
  // A decision report saved before the age limit existed starts its 7 days now, once.
  if (state.outcomes.some((item) => item.queuedAt === undefined)) { state.outcomes = state.outcomes.map((item) => ({ ...item, queuedAt: item.queuedAt ?? new Date().toISOString() })); save(); }
  return { state, save, failed: (): boolean => storageFailed };
};
