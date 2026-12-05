import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { release } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { connectEnvironment, defaultDataDirectory } from "../lifecycle/connect-environment.js";
import { connectCommit, connectVersion } from "../host/runtime-identity.js";
import { connectPaused } from "../persistence/connect-hold-store.js";
import { controlApiStatus } from "../control/control-api-port.js";
import { outboundProxyStatus } from "../upstream/outbound-proxy.js";
import { telemetryStatus } from "../upstream/otlp-export.js";
import type { FaultV1 } from "./report-faults.js";

/** The text that goes out, and the fingerprint that keeps it from going out twice. */
export interface ReportDraftV1 { readonly fingerprint: string; readonly title: string; readonly body: string; readonly version: string }

const versionLine = (version: string): string => /^\d+\.\d+/.exec(version)?.[0] ?? version;
/* A frame without its line and column, so a small move in a file keeps the same fingerprint. */
const frameKey = (frame: string): string => frame.replace(/:\d+:\d+\)$/, ")");

/** Component, error class, the top three frames and the version line. The same fault on the same line of releases is one report. */
export const reportFingerprint = (fault: Pick<FaultV1, "component" | "errorClass" | "frames" | "key">, version: string): string =>
  createHash("sha256").update([fault.component, fault.errorClass, ...fault.frames.slice(0, 3).map(frameKey), fault.key ?? "", versionLine(version)].join("\n")).digest("hex");

/** The marker an open issue carries in its body, so a later report finds it by search. */
export const fingerprintMarker = (fingerprint: string): string => `connect-fp-${fingerprint}`;

const installKind = (): string => {
  if (existsSync("/.dockerenv") || process.env.container !== undefined) return "docker";
  const app = process.env.ENCLAVIS_CONNECT_INSTALL_PATH ?? "";
  if (app.endsWith(".app") || process.execPath.includes(".app/Contents/")) return "desktop";
  if ((process.argv[1] ?? "").includes("/node_modules/")) return "npm";
  return process.platform === "darwin" ? "headless" : "tarball";
};

/* The last ledger event types with their times. No address, input or result leaves. */
const ledgerTail = (database: DatabaseSync, now: number): readonly { readonly type: string; readonly at: string }[] =>
  (database.prepare("SELECT lifecycle_state AS state, coalesce(failure_reason, effect_reason) AS reason, updated_at AS at FROM invocations WHERE updated_at >= ? ORDER BY updated_at DESC LIMIT 20").all(new Date(now - 86_400_000).toISOString()) as { state: string; reason: string | null; at: string }[])
    .map((row) => ({ type: row.reason === null ? row.state : `${row.state}:${row.reason}`, at: row.at }));

/* Settings as on and off, never their values. */
const settingFlags = (database: DatabaseSync | undefined) => {
  const flag = (read: () => boolean): boolean | "unknown" => { try { return read(); } catch { return "unknown"; } };
  return {
    headless: connectEnvironment.headless(),
    telemetry: flag(() => telemetryStatus().source !== "none"),
    outboundProxy: flag(() => outboundProxyStatus().source !== "none"),
    controlApi: flag(() => controlApiStatus().on),
    paused: database === undefined ? "unknown" : flag(() => connectPaused(database)),
    touchId: existsSync(join(connectEnvironment.dataDirectory() ?? defaultDataDirectory(), "touch-id-on")),
  };
};

/** Builds the exact issue text for one fault: a plain summary, the marker, then the connect-report/v1 JSON. */
export const draftReport = (fault: FaultV1, database: DatabaseSync | undefined, extra: { readonly feedback?: object } = {}): ReportDraftV1 => {
  const version = connectVersion();
  const fingerprint = reportFingerprint(fault, version);
  let schema: number | "unknown" = "unknown";
  let ledger: ReturnType<typeof ledgerTail> = [];
  if (database !== undefined) {
    try { schema = Number((database.prepare("PRAGMA user_version").get() as { user_version: number }).user_version); } catch { /* unknown */ }
    try { ledger = ledgerTail(database, Date.parse(fault.at)); } catch { /* none */ }
  }
  const report = {
    schema: "connect-report/v1",
    fingerprint,
    trigger: fault.trigger,
    component: fault.component,
    error: { class: fault.errorClass, message: fault.message, frames: fault.frames },
    connect: { version, commit: connectCommit(), schema, install: installKind() },
    system: { os: process.platform, osVersion: release(), cpu: process.arch },
    ledger,
    settings: settingFlags(database),
    reproduce: fault.reproduce,
    ...(fault.route === undefined ? {} : { route: fault.route }),
    ...(extra.feedback === undefined ? {} : { feedback: extra.feedback }),
    at: fault.at,
  };
  const title = `[connect-report] ${fault.component}: ${fault.errorClass} (${fault.trigger})`.slice(0, 256);
  const body = [
    `Connect ${version} on ${process.platform} ${process.arch} found a problem in ${fault.component}.`,
    "",
    `${fault.errorClass}: ${fault.message}`,
    "",
    `Fingerprint: \`${fingerprintMarker(fingerprint)}\``,
    "",
    "```json",
    JSON.stringify(report, null, 2),
    "```",
    "",
  ].join("\n").slice(0, 60_000);
  return { fingerprint, title, body, version };
};
