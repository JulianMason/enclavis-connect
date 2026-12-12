/*
 * A model delegation a program on this computer asks the Connect window for (browser-access.ts). The
 * program sends a label, how long, and the models when it wants fewer than all. Connect checks the ask
 * as it would issue it, and the window shows Connect's own words for it. On Approve Connect issues
 * exactly that, once, and the program reads the credential once with its answer and keeps it in its
 * own file. Activity says what was given and that the window approved it.
 */
import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { delegationRefused, makeModelDelegation } from "../persistence/harness-token-store.js";
import { projectionChanged } from "../persistence/projection-changes.js";
import type { ProgramPlan, ProgramSetup } from "./browser-access.js";

export type DelegationAskV1 = { readonly label: string; readonly lifetimeMs?: number; readonly models?: readonly string[] };
type Named = ProgramPlan & { readonly asked: DelegationAskV1 };

const HERE = process.platform === "darwin" ? "this Mac" : "this computer";
const HOUR = 3_600_000;
const counted = (count: number, one: string): string => `${count} ${one}${count === 1 ? "" : "s"}`;
const listed = (items: readonly string[]): string => items.length === 1 ? items[0]! : `${items.slice(0, -1).join(", ")} and ${items.at(-1)!}`;

/** How long, in words: whole hours and minutes. */
export const lasting = (ms: number): string => {
  const hours = Math.floor(ms / HOUR);
  const minutes = Math.round((ms % HOUR) / 60_000);
  return [hours > 0 ? counted(hours, "hour") : "", minutes > 0 ? counted(minutes, "minute") : ""].filter(Boolean).join(" and ") || "under a minute";
};

/** Connect's words for a delegation, as the window shows it and Activity keeps it. */
export const delegationWords = (asked: DelegationAskV1): string =>
  `Let “${asked.label.trim()}” use ${asked.models === undefined ? "your models" : `only ${listed([...new Set(asked.models)])} of your models`} for ${lasting(asked.lifetimeMs ?? HOUR)}`;

export const createDelegationAsk = (database: DatabaseSync): ProgramSetup<Named, DelegationAskV1> => ({
  name: async (asked) => {
    const refused = delegationRefused(database, asked.label, asked.lifetimeMs, asked.models);
    if (refused !== undefined) return { refused };
    const lines = [delegationWords(asked)];
    return { digest: createHash("sha256").update(JSON.stringify([asked.label, asked.lifetimeMs ?? null, asked.models ?? null])).digest("hex"), lines, asked };
  },
  async run(approved) {
    const issued = makeModelDelegation(database, approved.asked.label, approved.asked.lifetimeMs, approved.asked.models);
    if ("refused" in issued) throw new Error(issued.refused);
    database.prepare("INSERT INTO trust_changes (scope, key, value_json, origin, note, at) VALUES ('program', 'browser_change', ?, 'person', ?, ?)")
      .run(JSON.stringify("Delegate your models"), `${approved.lines[0]!.slice(0, 200)}. Asked by a program on ${HERE}, approved by you in the app`, issued.made.createdAt);
    projectionChanged(database);
    console.log(`Delegation: asked by a program on ${HERE}, approved in the app`);
    return { schema: "HarnessTokenChangedV1", op: "delegate", token: issued.token, delegation: issued.made };
  },
});
