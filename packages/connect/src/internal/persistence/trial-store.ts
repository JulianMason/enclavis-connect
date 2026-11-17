import type { DatabaseSync } from "node:sqlite";

/** What started a call that no harness asked for. Only Connect's own rows say so, so a harness cannot pass its call off as one. */
export type StartedByV1 = "schedule" | "webhook" | "trial";

export const addTrial = (db: DatabaseSync, trial: { readonly clientRequestId: string; readonly attachmentId: string; readonly tool: string; readonly version: number }, at: string): void => {
  db.prepare("INSERT INTO trial_runs (client_request_id, attachment_id, tool_name, version, invocation_id, started_at) VALUES (?, ?, ?, ?, NULL, ?)").run(trial.clientRequestId, trial.attachmentId, trial.tool, trial.version, at);
};

/** The version a trial runs, when the person started this call from the review sheet. */
export const trialFor = (db: DatabaseSync, clientRequestId: string, attachmentId: string): { readonly tool: string; readonly version: number } | undefined => {
  const row = db.prepare("SELECT tool_name, version FROM trial_runs WHERE client_request_id = ? AND attachment_id = ?").get(clientRequestId, attachmentId) as { tool_name: string; version: number } | undefined;
  return row === undefined ? undefined : { tool: row.tool_name, version: Number(row.version) };
};

export const markTrial = (db: DatabaseSync, clientRequestId: string, invocationId: string): void => {
  db.prepare("UPDATE trial_runs SET invocation_id = ? WHERE client_request_id = ? AND invocation_id IS NULL").run(invocationId, clientRequestId);
};

/** Every call a schedule, a webhook or a trial started, by invocation. */
export const startedByAll = (db: DatabaseSync): ReadonlyMap<string, StartedByV1> => new Map([
  ...(db.prepare("SELECT r.invocation_id, json_extract(s.timetable_json, '$.kind') AS kind FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id WHERE r.invocation_id IS NOT NULL").all() as { invocation_id: string; kind: string }[])
    .map((row) => [row.invocation_id, row.kind === "webhook" ? "webhook" : "schedule"] as const),
  ...(db.prepare("SELECT invocation_id FROM trial_runs WHERE invocation_id IS NOT NULL").all() as { invocation_id: string }[]).map((row) => [row.invocation_id, "trial"] as const),
]);

export const startedBy = (db: DatabaseSync, invocationId: string): StartedByV1 | undefined => {
  const kind = (db.prepare("SELECT json_extract(s.timetable_json, '$.kind') AS kind FROM schedule_runs r JOIN schedules s ON s.schedule_id = r.schedule_id WHERE r.invocation_id = ?").get(invocationId) as { kind: string } | undefined)?.kind;
  if (kind !== undefined) return kind === "webhook" ? "webhook" : "schedule";
  return db.prepare("SELECT 1 FROM trial_runs WHERE invocation_id = ?").get(invocationId) === undefined ? undefined : "trial";
};
export const startedByWords: Readonly<Record<StartedByV1, string>> = { schedule: "A schedule", webhook: "A webhook", trial: "A trial from the review sheet" };
