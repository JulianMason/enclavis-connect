import { randomBytes } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { FaultV1 } from "./report-faults.js";
import type { ReportDraftV1 } from "./report-body.js";

export type ReportModeV1 = "ask" | "auto" | "off";
export type ReportStatusV1 = "held" | "queued" | "sent" | "dropped" | "refused";
export type ReportEventKindV1 = "made" | "repeat" | "held" | "queued" | "sent" | "commented" | "dropped" | "refused" | "failed" | "mode" | "settings";

export interface ReportSettingsV1 { readonly mode: ReportModeV1; readonly repository?: string; readonly connectionId?: string; readonly intakeUrl?: string; readonly setAt: string }
export interface ReportRowV1 {
  readonly reportId: string; readonly fingerprint: string; readonly trigger: FaultV1["trigger"]; readonly component: string; readonly errorClass: string;
  readonly status: ReportStatusV1; readonly title: string; readonly body: string; readonly seenCount: number; readonly versions: readonly string[];
  readonly sentTo?: "github" | "intake"; readonly issueNumber?: number; readonly issueUrl?: string; readonly commentOwed: boolean; readonly lastCommentAt?: string;
  readonly tries: number; readonly nextTryAt?: string; readonly firstSeenAt: string; readonly lastSeenAt: string;
}

type Raw = Record<string, string | number | null>;
const opt = <T>(value: string | number | null | undefined): T | undefined => value === null || value === undefined ? undefined : value as T;
const rowOf = (raw: Raw): ReportRowV1 => ({
  reportId: String(raw.report_id), fingerprint: String(raw.fingerprint), trigger: raw.trigger as FaultV1["trigger"], component: String(raw.component), errorClass: String(raw.error_class),
  status: raw.status as ReportStatusV1, title: String(raw.title), body: String(raw.body), seenCount: Number(raw.seen_count), versions: JSON.parse(String(raw.versions_json)) as string[],
  ...(raw.sent_to === null ? {} : { sentTo: raw.sent_to as "github" | "intake" }),
  ...(raw.issue_number === null ? {} : { issueNumber: Number(raw.issue_number) }),
  ...(raw.issue_url === null ? {} : { issueUrl: String(raw.issue_url) }),
  commentOwed: raw.comment_owed === 1,
  ...(raw.last_comment_at === null ? {} : { lastCommentAt: String(raw.last_comment_at) }),
  tries: Number(raw.tries),
  ...(raw.next_try_at === null ? {} : { nextTryAt: String(raw.next_try_at) }),
  firstSeenAt: String(raw.first_seen_at), lastSeenAt: String(raw.last_seen_at),
});

export const readReportSettings = (database: DatabaseSync): ReportSettingsV1 => {
  const raw = database.prepare("SELECT mode, repository, connection_id, intake_url, set_at FROM report_settings WHERE settings_id = 1").get() as Raw;
  return { mode: raw.mode as ReportModeV1, ...(opt<string>(raw.repository) === undefined ? {} : { repository: String(raw.repository) }), ...(opt<string>(raw.connection_id) === undefined ? {} : { connectionId: String(raw.connection_id) }), ...(opt<string>(raw.intake_url) === undefined ? {} : { intakeUrl: String(raw.intake_url) }), setAt: String(raw.set_at) };
};

export const reportEvent = (database: DatabaseSync, reportId: string | undefined, kind: ReportEventKindV1, detail: string, at: string): void => {
  database.prepare("INSERT INTO report_events (report_id, kind, detail, at) VALUES (?, ?, ?, ?)").run(reportId ?? null, kind, detail.slice(0, 512), at);
};

export const writeReportSettings = (database: DatabaseSync, next: Omit<ReportSettingsV1, "setAt">, at: string): ReportSettingsV1 => {
  const before = readReportSettings(database);
  database.prepare("UPDATE report_settings SET mode = ?, repository = ?, connection_id = ?, intake_url = ?, set_at = ? WHERE settings_id = 1").run(next.mode, next.repository ?? null, next.connectionId ?? null, next.intakeUrl ?? null, at);
  if (before.mode !== next.mode) reportEvent(database, undefined, "mode", `${before.mode} to ${next.mode}`, at);
  if (before.repository !== next.repository || before.connectionId !== next.connectionId || before.intakeUrl !== next.intakeUrl) reportEvent(database, undefined, "settings", `repository ${next.repository ?? "none"}, intake ${next.intakeUrl === undefined ? "none" : "set"}`, at);
  return readReportSettings(database);
};

export const listReports = (database: DatabaseSync): readonly ReportRowV1[] =>
  (database.prepare("SELECT * FROM reports ORDER BY last_seen_at DESC").all() as Raw[]).map(rowOf);

export const findReport = (database: DatabaseSync, idOrFingerprint: string): ReportRowV1 | undefined => {
  const raw = database.prepare("SELECT * FROM reports WHERE report_id = ? OR fingerprint = ?").get(idOrFingerprint, idOrFingerprint) as Raw | undefined;
  return raw === undefined ? undefined : rowOf(raw);
};

/**
 * Keeps one fault. A new fingerprint is held under ask or off and queued under
 * auto. A repeat counts up and adds its version; once the first report went
 * out, a repeat owes one comment. A known secret in the text stores a plain
 * note in place of the body and refuses the send.
 */
export const recordReport = (database: DatabaseSync, fault: FaultV1, draft: ReportDraftV1, mode: ReportModeV1, secretAt: number | undefined): ReportRowV1 => {
  const at = fault.at;
  const before = findReport(database, draft.fingerprint);
  if (before !== undefined) {
    const versions = before.versions.includes(draft.version) ? before.versions : [...before.versions, draft.version].slice(-20);
    database.prepare("UPDATE reports SET seen_count = seen_count + 1, versions_json = ?, last_seen_at = ?, comment_owed = CASE WHEN status = 'sent' THEN 1 ELSE comment_owed END WHERE report_id = ?").run(JSON.stringify(versions), at, before.reportId);
    reportEvent(database, before.reportId, "repeat", `seen ${before.seenCount + 1} times`, at);
    return findReport(database, before.reportId)!;
  }
  const reportId = randomBytes(4).toString("hex");
  const refused = secretAt !== undefined;
  const status: ReportStatusV1 = refused ? "refused" : mode === "auto" ? "queued" : "held";
  const body = refused ? "This report held a value Connect keeps sealed, so its text was not kept and it will not be sent." : draft.body;
  database.prepare("INSERT INTO reports (report_id, fingerprint, trigger, component, error_class, status, title, body, seen_count, versions_json, comment_owed, tries, next_try_at, first_seen_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, 0, 0, ?, ?, ?)")
    .run(reportId, draft.fingerprint, fault.trigger, fault.component.slice(0, 80), fault.errorClass, status, draft.title, body, JSON.stringify([draft.version]), status === "queued" ? at : null, at, at);
  reportEvent(database, reportId, "made", `${fault.trigger} in ${fault.component}`, at);
  reportEvent(database, reportId, status === "refused" ? "refused" : status, refused ? "a sealed value was in the text" : mode === "off" ? "reports are off" : mode === "ask" ? "waits for the owner" : "sends on its own", at);
  return findReport(database, reportId)!;
};

export const setReportStatus = (database: DatabaseSync, reportId: string, status: ReportStatusV1, at: string, detail: string): void => {
  database.prepare("UPDATE reports SET status = ?, tries = CASE WHEN ? = 'queued' THEN 0 ELSE tries END, next_try_at = CASE WHEN ? = 'queued' THEN ? ELSE next_try_at END WHERE report_id = ?").run(status, status, status, at, reportId);
  reportEvent(database, reportId, status, detail, at);
};

const dayMs = 86_400_000;

/** Reports that may go now: queued ones whose wait is over, and sent ones that owe a comment and had none in the last day. */
export const dueReports = (database: DatabaseSync, now: number, commentsToo: boolean): readonly ReportRowV1[] => {
  const at = new Date(now).toISOString();
  const dayAgo = new Date(now - dayMs).toISOString();
  return (database.prepare(`SELECT * FROM reports WHERE (status = 'queued' AND (next_try_at IS NULL OR next_try_at <= ?)) OR (? = 1 AND status = 'sent' AND comment_owed = 1 AND (last_comment_at IS NULL OR last_comment_at <= ?) AND (next_try_at IS NULL OR next_try_at <= ?)) ORDER BY first_seen_at`).all(at, commentsToo ? 1 : 0, dayAgo, at) as Raw[]).map(rowOf);
};

export const markSent = (database: DatabaseSync, reportId: string, to: "github" | "intake", issue: { readonly number?: number; readonly url?: string }, at: string, commented: boolean): void => {
  database.prepare("UPDATE reports SET status = 'sent', sent_to = ?, issue_number = coalesce(?, issue_number), issue_url = coalesce(?, issue_url), comment_owed = 0, last_comment_at = CASE WHEN ? = 1 THEN ? ELSE last_comment_at END, tries = 0, next_try_at = NULL WHERE report_id = ?")
    .run(to, issue.number ?? null, issue.url ?? null, commented ? 1 : 0, at, reportId);
  reportEvent(database, reportId, commented ? "commented" : "sent", `${to}${issue.number === undefined ? "" : ` issue ${issue.number}`}`, at);
};

/** A failed try waits before the next: the time the service asked for, or a doubling wait up to a day. */
export const markFailed = (database: DatabaseSync, reportId: string, at: number, detail: string, waitMs?: number): void => {
  const tries = Number((database.prepare("SELECT tries FROM reports WHERE report_id = ?").get(reportId) as { tries: number }).tries) + 1;
  const wait = waitMs ?? Math.min(60_000 * 2 ** tries, dayMs);
  database.prepare("UPDATE reports SET tries = ?, next_try_at = ? WHERE report_id = ?").run(tries, new Date(at + wait).toISOString(), reportId);
  reportEvent(database, reportId, "failed", `${detail}; next try in ${Math.round(wait / 1000)}s`, new Date(at).toISOString());
};

/* ponytail: bounds by time and size: 90 days, then oldest first until the bodies fit in 2 MB. */
export const pruneReports = (database: DatabaseSync, now: number): void => {
  database.prepare("DELETE FROM reports WHERE last_seen_at < ? AND status <> 'queued'").run(new Date(now - 90 * dayMs).toISOString());
  database.prepare("DELETE FROM report_events WHERE at < ?").run(new Date(now - 90 * dayMs).toISOString());
  while (Number((database.prepare("SELECT coalesce(sum(length(body)), 0) AS size FROM reports").get() as { size: number }).size) > 2_000_000) {
    database.prepare("DELETE FROM reports WHERE report_id = (SELECT report_id FROM reports ORDER BY last_seen_at LIMIT 1)").run();
  }
};
