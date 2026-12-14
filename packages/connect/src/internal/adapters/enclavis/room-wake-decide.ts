import type { JsonV1, RoomWakeDecideV1, RoomWakeDecidedV1 } from "@enclavis/connect-sdk/contracts";
import { accountIdPattern } from "./room-wake-levels.js";
import type { RoomWakeChangeV1 } from "./room-wake-project.js";

// Enclavis may ask for the owner's Accept, Discard or Undo of one wake's change, but never makes it.
// Each request parks as an ask in the Connect window, and only Approve there runs the same change the
// row's own button runs. One request per wake waits at a time. A request that waits when Connect stops
// ends expired once Enclavis is back, because an ask never outlives a restart.

type Decision = RoomWakeDecideV1["decision"];
type Status = RoomWakeDecidedV1["status"];
/** What the window asks and what Approve runs, or the plain reason there is nothing to decide. */
export type RoomWakeDecideTargetV1 = { readonly change: RoomWakeChangeV1; readonly lines: readonly string[] } | string;
/** Asks the window once. The answer comes once: approved, declined, or expired at the time every ask has. The return withdraws it. */
export type RoomWakeAskV1 = (who: string, lines: readonly string[], answer: (outcome: "approved" | "declined" | "expired") => void) => () => void;
/** A request that waited when Connect stopped. */
export interface RoomWakeDecideStoredV1 { readonly requestIds: readonly string[]; readonly wakeId: string; readonly decision: Decision }
type Entry = { readonly requestIds: string[]; readonly wakeId: string; readonly decision: Decision; status: Status; result?: Pick<RoomWakeDecidedV1, "message" | "filesChanged" | "undone">; withdraw?: () => void };

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** Enclavis names a wake `wake-` and a lower case version 4 UUID, the shape the desktop link takes too. */
const wakeIdShape = /^wake-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const keys = ["schema", "requestId", "wakeId", "decision", "requestedBy", "requestedByName"];
const decisions: readonly Decision[] = ["accept", "discard", "undo"];
/** The name is shown to the owner as plain text, so it is short and holds no control or format characters. */
const nameLimit = 80;
const unsafe = /[\p{Cc}\p{Cf}\u2028\u2029]/u;
/** Kept answers, so a repeated request gets its status back. Only settled ones are let go. */
const keptAnswers = 256;

/** Reads a wake.decide payload, or nothing when any part is out of shape. */
export const readDecide = (value: JsonV1): RoomWakeDecideV1 | undefined => {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined;
  const item = value as Record<string, JsonV1>;
  if (Object.keys(item).length !== keys.length || !keys.every((key) => Object.hasOwn(item, key)) || item.schema !== "RoomWakeDecideV1") return undefined;
  const { requestId, wakeId, decision, requestedBy, requestedByName } = item;
  if (typeof requestId !== "string" || !uuid.test(requestId) || typeof wakeId !== "string" || !wakeIdShape.test(wakeId) || !decisions.includes(decision as Decision)) return undefined;
  if (typeof requestedBy !== "string" || !accountIdPattern.test(requestedBy) || typeof requestedByName !== "string" || requestedByName.trim() !== requestedByName || requestedByName.length === 0 || requestedByName.length > nameLimit || unsafe.test(requestedByName)) return undefined;
  return { schema: "RoomWakeDecideV1", requestId, wakeId, decision: decision as Decision, requestedBy, requestedByName };
};

export const createRoomWakeDecide = (options: {
  readonly send: (answer: RoomWakeDecidedV1) => Promise<boolean>;
  readonly ask: RoomWakeAskV1;
  readonly target: (wakeId: string, decision: Decision) => RoomWakeDecideTargetV1;
  readonly apply: (change: RoomWakeChangeV1) => Promise<string | undefined>;
  readonly stored: readonly RoomWakeDecideStoredV1[];
  readonly store: (waiting: RoomWakeDecideStoredV1[]) => void;
}) => {
  const entries = new Map<string, Entry>();
  // What waited when Connect stopped ends expired, and a repeat of it gets that answer.
  let restarted: Entry[] = options.stored.map((item) => ({ requestIds: [...item.requestIds], wakeId: item.wakeId, decision: item.decision, status: "expired" }));
  for (const entry of restarted) for (const requestId of entry.requestIds) entries.set(requestId, entry);
  const tell = (entry: Entry, requestId: string) => options.send({ schema: "RoomWakeDecidedV1", requestId, wakeId: entry.wakeId, decision: entry.decision, status: entry.status, ...entry.result });
  // Kept on disk: what waits now, and what waited before a restart until Enclavis has heard it expired.
  const store = (): void => options.store([...[...new Set(entries.values())].filter((entry) => entry.status === "waiting"), ...restarted].map(({ requestIds, wakeId, decision }) => ({ requestIds: [...requestIds], wakeId, decision })));
  const finish = (entry: Entry, status: Exclude<Status, "waiting">, result?: Entry["result"]): void => {
    if (entry.status !== "waiting") return;
    entry.status = status; entry.result = result; entry.withdraw?.();
    console.error(JSON.stringify({ event: "room_wake_decided", wakeId: entry.wakeId, decision: entry.decision, status }));
    for (const requestId of entry.requestIds) tell(entry, requestId);
    for (const [requestId, kept] of entries) { if (entries.size <= keptAnswers) break; if (kept.status !== "waiting") entries.delete(requestId); }
    store();
  };
  const waitingFor = (wakeId: string): Entry | undefined => [...entries.values()].find((entry) => entry.wakeId === wakeId && entry.status === "waiting");
  return {
    /** Takes one wake.decide. A bad payload is dropped; a repeat answers with the status it has now. */
    receive: (payload: JsonV1): void => {
      const input = readDecide(payload);
      if (input === undefined) { console.error(JSON.stringify({ event: "room_wake_decide_dropped" })); return; }
      const known = entries.get(input.requestId);
      if (known !== undefined) { tell(known, input.requestId); return; }
      // A second request for a wake that already waits follows the first one, and hears its answer too.
      const open = waitingFor(input.wakeId);
      if (open !== undefined) { open.requestIds.push(input.requestId); entries.set(input.requestId, open); store(); tell(open, input.requestId); return; }
      const entry: Entry = { requestIds: [input.requestId], wakeId: input.wakeId, decision: input.decision, status: "waiting" };
      entries.set(input.requestId, entry);
      const target = options.target(input.wakeId, input.decision);
      if (typeof target === "string") { finish(entry, "refused", { message: target }); return; }
      store(); tell(entry, input.requestId);
      console.error(JSON.stringify({ event: "room_wake_decide_waiting", wakeId: entry.wakeId, decision: entry.decision }));
      entry.withdraw = options.ask(input.requestedByName, target.lines, (outcome) => {
        if (outcome !== "approved") { finish(entry, outcome); return; }
        // A change that works settles through decided() with what it did; one that is refused says why.
        void options.apply(target.change).catch(() => "Connect could not do that. Nothing was changed.").then((refused) => finish(entry, refused === undefined ? "done" : "refused", refused === undefined ? undefined : { message: refused }));
      });
    },
    /** The owner decided this wake's change, in the window or on the row. A request for the same decision is done; any other no longer applies. */
    decided: (wakeId: string | undefined, decision: Decision, result: Pick<RoomWakeDecidedV1, "filesChanged" | "undone">, refusal: string): void => {
      const entry = wakeId === undefined ? undefined : waitingFor(wakeId);
      if (entry !== undefined) finish(entry, entry.decision === decision ? "done" : "refused", entry.decision === decision ? result : { message: refusal });
    },
    /** What waits for the owner's Approve now. */
    waiting: (): { readonly wakeId: string; readonly decision: Decision }[] => [...new Set(entries.values())].filter((entry) => entry.status === "waiting").map(({ wakeId, decision }) => ({ wakeId, decision })),
    /** Once Enclavis is back after a restart, what waited before is answered expired. */
    ready: (): void => {
      if (restarted.length === 0) return;
      for (const entry of restarted) {
        void Promise.all(entry.requestIds.map(id => tell(entry, id))).then(acks => {
          if (!acks.every(Boolean) || !restarted.includes(entry)) return;
          restarted = restarted.filter(item => item !== entry);
          store();
        });
      }
    },
  };
};
