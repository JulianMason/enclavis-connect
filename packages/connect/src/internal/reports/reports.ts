import type { BackgroundClock } from "../background-clock.js";
import type { CredentialStore } from "../credentials/os-credential-store.js";
import type { OwnerDatabase } from "../persistence/owner-database.js";
import { listFeedback } from "../persistence/agent-feedback-store.js";
import { gitHubKey } from "../control/skill-commands.js";
import { noteFault, reportsNow, setFaultSink, takeSpooledFaults, type FaultV1 } from "./report-faults.js";
import { draftReport } from "./report-body.js";
import { findKnownSecret, redactText } from "./report-redact.js";
import { gitHubTransport, intakeTransport, type ReportTransportV1 } from "./report-send.js";
import { dueReports, findReport, listReports, markFailed, markSent, pruneReports, readReportSettings, recordReport, setReportStatus, writeReportSettings, type ReportModeV1, type ReportRowV1, type ReportSettingsV1 } from "./report-store.js";

export interface ReportsV1 {
  /** Runs the health and integrity check once; a failure becomes a report. */
  checkHealth(): void;
  /** Sends what may go now. Only one drain runs at a time. */
  drain(ownerAsked?: boolean): Promise<void>;
  make(text: string): ReportRowV1;
  fromFeedback(feedbackId: number): ReportRowV1 | undefined;
  list(): { readonly settings: ReportSettingsV1; readonly reports: readonly Omit<ReportRowV1, "body">[] };
  show(id: string): ReportRowV1 | undefined;
  send(id: string): Promise<ReportRowV1 | { readonly refused: string }>;
  drop(id: string): ReportRowV1 | undefined;
  setMode(mode: ReportModeV1): ReportSettingsV1;
  setSettings(next: { readonly repository?: string | null; readonly connectionId?: string | null; readonly intakeUrl?: string | null }): ReportSettingsV1;
  close(): void;
}

let active: ReportsV1 | undefined;
/** The open reports owner, for the control routes. */
export const activeReports = (): ReportsV1 | undefined => active;

/* Every sealed value Connect keeps for a model or tool connection, and each string inside a stored grant. */
const knownSecrets = async (database: OwnerDatabase["database"], credentials: CredentialStore): Promise<readonly string[]> => {
  const accounts = (database.prepare("SELECT credential_locator AS account FROM model_connections WHERE credential_locator IS NOT NULL UNION SELECT credential_locator FROM tool_connections WHERE credential_locator IS NOT NULL").all() as { account: string }[]).map((row) => row.account);
  const found: string[] = [];
  const leaves = (value: unknown): void => {
    if (typeof value === "string") { if (value.length >= 8) found.push(value); }
    else if (typeof value === "object" && value !== null) Object.values(value).forEach(leaves);
  };
  for (const account of accounts) {
    const stored = await credentials.read({ kind: "api_key", account });
    if (stored === undefined) continue;
    if (stored.length >= 8) found.push(stored);
    try { leaves(JSON.parse(stored)); } catch { /* a plain key */ }
  }
  return found;
};

/**
 * Connect's reports about itself. Faults come in through noteFault; each is
 * kept once per fingerprint and goes out only as the owner's setting says.
 */
export const createReports = (options: { readonly database: OwnerDatabase; readonly credentials: CredentialStore; readonly clock: BackgroundClock }): ReportsV1 => {
  const database = options.database.database;
  let secrets: readonly string[] = [];
  const refreshSecrets = async (): Promise<readonly string[]> => { secrets = await knownSecrets(database, options.credentials); return secrets; };
  const keep = (fault: FaultV1, extra: { readonly feedback?: object } = {}): ReportRowV1 => {
    const draft = draftReport(fault, database, extra);
    return recordReport(database, fault, draft, readReportSettings(database).mode, findKnownSecret(draft.body, secrets));
  };
  const sink = (fault: FaultV1): void => {
    try { keep(fault); } catch { /* a report is never worth a second failure */ }
    if (readReportSettings(database).mode === "auto") void reports.drain().catch(() => undefined);
  };

  const transport = (settings: ReportSettingsV1): ReportTransportV1 | undefined => {
    if (settings.repository !== undefined && settings.connectionId !== undefined) return gitHubTransport(settings.repository, () => gitHubKey(database, options.credentials, settings.connectionId), reportsNow);
    if (settings.intakeUrl !== undefined) return intakeTransport(settings.intakeUrl);
    return undefined;
  };

  /* Sends one report. A known secret refuses it for good; a failed try waits as the service or the backoff says. */
  const sendOne = async (report: ReportRowV1, to: ReportTransportV1, fresh: readonly string[]): Promise<void> => {
    const now = reportsNow();
    if (findKnownSecret(report.body, fresh) !== undefined || findKnownSecret(report.title, fresh) !== undefined) {
      database.prepare("UPDATE reports SET body = ? WHERE report_id = ?").run("This report held a value Connect keeps sealed, so its text was not kept and it will not be sent.", report.reportId);
      setReportStatus(database, report.reportId, "refused", new Date(now).toISOString(), "a sealed value was in the text");
      return;
    }
    try {
      const outcome = await to.send(report, process.platform);
      if (outcome.kind === "sent") markSent(database, report.reportId, to.to, outcome, new Date(reportsNow()).toISOString(), outcome.commented);
      else markFailed(database, report.reportId, reportsNow(), outcome.reason, outcome.waitMs);
    } catch (error) {
      markFailed(database, report.reportId, reportsNow(), redactText(error instanceof Error ? error.message : String(error)).slice(0, 200));
    }
  };

  let draining: Promise<void> | undefined;
  const drainNow = async (ownerAsked: boolean): Promise<void> => {
    const settings = readReportSettings(database);
    pruneReports(database, reportsNow());
    if (settings.mode === "off" && !ownerAsked) return;
    const due = dueReports(database, reportsNow(), settings.mode === "auto" || ownerAsked);
    if (due.length === 0) return;
    const to = transport(settings);
    if (to === undefined) return;
    let fresh: readonly string[];
    try { fresh = await refreshSecrets(); } catch {
      for (const report of due) markFailed(database, report.reportId, reportsNow(), "sealed values could not be read to check the text");
      return;
    }
    for (const report of due) {
      await sendOne(report, to, fresh);
      const after = findReport(database, report.reportId);
      if (after?.status === "queued" || after?.status === "sent" && after.commentOwed) break;
    }
  };

  const reports: ReportsV1 = {
    checkHealth: () => {
      try {
        options.database.verifyIdentity();
        const result = database.prepare("PRAGMA quick_check").get() as { quick_check?: string } | undefined;
        if (result?.quick_check !== "ok") throw Object.assign(new Error("The database integrity check did not pass."), { name: "IntegrityCheckFailed" });
      } catch (error) { noteFault("health", "database", error); }
    },
    drain: (ownerAsked = false) => {
      draining ??= drainNow(ownerAsked).finally(() => { draining = undefined; });
      return draining;
    },
    make: (text) => {
      const error = Object.assign(new Error(text.slice(0, 600)), { name: "OwnerReport" });
      const at = new Date(reportsNow()).toISOString();
      const fault: FaultV1 = { trigger: "by_hand", component: "owner", errorClass: "OwnerReport", message: redactText(error.message), frames: [], reproduce: [], key: redactText(error.message), at };
      const row = keep(fault);
      if (readReportSettings(database).mode === "auto") void reports.drain().catch(() => undefined);
      return row;
    },
    fromFeedback: (feedbackId) => {
      const item = (listFeedback(database).items as { feedbackId: number; agentId: string; kind: string; about: string; text: string; at: string }[]).find((entry) => entry.feedbackId === feedbackId);
      if (item === undefined) return undefined;
      const at = new Date(reportsNow()).toISOString();
      const fault: FaultV1 = { trigger: "feedback", component: `feedback:${item.kind}`.slice(0, 80), errorClass: "AgentFeedback", message: redactText(item.text).slice(0, 600), frames: [], reproduce: [], key: `feedback ${item.feedbackId} ${item.at}`, at };
      const row = keep(fault, { feedback: { agent: redactText(item.agentId).slice(0, 80), aboutKind: item.kind, about: redactText(item.about).slice(0, 200) } });
      if (readReportSettings(database).mode === "auto") void reports.drain().catch(() => undefined);
      return row;
    },
    list: () => ({ settings: readReportSettings(database), reports: listReports(database).map(({ body: _body, ...rest }) => rest) }),
    show: (id) => findReport(database, id),
    send: async (id) => {
      const report = findReport(database, id);
      if (report === undefined) return { refused: "That report is not on this Mac." };
      if (report.status === "refused") return { refused: "This report held a sealed value, so it will not be sent." };
      if (readReportSettings(database).mode === "off") return { refused: "Reports are off. Choose ask or auto to send one." };
      if (transport(readReportSettings(database)) === undefined) return { refused: "Name a GitHub repository and connection, or an intake address, first." };
      if (report.status === "held" || report.status === "dropped") setReportStatus(database, report.reportId, "queued", new Date(reportsNow()).toISOString(), "the owner sent it");
      else if (report.status === "queued") database.prepare("UPDATE reports SET next_try_at = ? WHERE report_id = ?").run(new Date(reportsNow()).toISOString(), report.reportId);
      await draining;
      await reports.drain(true);
      return findReport(database, report.reportId)!;
    },
    drop: (id) => {
      const report = findReport(database, id);
      if (report === undefined) return undefined;
      if (report.status !== "dropped") setReportStatus(database, report.reportId, "dropped", new Date(reportsNow()).toISOString(), "the owner dropped it");
      return findReport(database, report.reportId);
    },
    setMode: (mode) => {
      const before = readReportSettings(database);
      const next = writeReportSettings(database, { ...before, mode }, new Date(reportsNow()).toISOString());
      if (mode === "auto") void reports.drain().catch(() => undefined);
      return next;
    },
    setSettings: (change) => {
      const before = readReportSettings(database);
      const pick = <K extends "repository" | "connectionId" | "intakeUrl">(key: K) => change[key] === undefined ? before[key] : change[key] ?? undefined;
      const { setAt: _setAt, ...rest } = before;
      return writeReportSettings(database, { ...rest, repository: pick("repository"), connectionId: pick("connectionId"), intakeUrl: pick("intakeUrl") } as Omit<ReportSettingsV1, "setAt">, new Date(reportsNow()).toISOString());
    },
    close: () => { setFaultSink(undefined); if (active === reports) active = undefined; },
  };

  void refreshSecrets().catch(() => undefined);
  for (const fault of takeSpooledFaults()) { try { keep(fault); } catch { /* skip a fault that cannot be kept */ } }
  setFaultSink(sink);
  active = reports;
  options.clock.every({ name: "reports_drain_failed", everyMs: 60_000, now: true, quiet: true, run: () => reports.drain() });
  options.clock.every({ name: "reports_health_failed", everyMs: 3_600_000, quiet: true, run: () => reports.checkHealth() });
  return reports;
};
