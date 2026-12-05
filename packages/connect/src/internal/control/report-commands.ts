import type { WireObject, WireValue } from "../agents/wire-value.js";
import { isWireObject, isWireText, parseWireValue } from "../agents/wire-value.js";
import { activeReports } from "../reports/reports.js";
import type { CommandResponse } from "./connection-commands.js";

/** The owner's reports about Connect itself: read them, make one, send, drop, and choose ask, auto or off. */
export type ReportActionV1 = { readonly kind: "reports"; readonly path: `/reports/${string}`; readonly input: WireObject };

const keys = (value: WireObject, allowed: readonly string[], required: readonly string[] = allowed): boolean => Object.keys(value).every((key) => allowed.includes(key)) && required.every((key) => value[key] !== undefined);
const text = (value: WireValue | undefined, maximum = 256): value is string => isWireText(value) && value.length >= 1 && value.length <= maximum;
const reportId = (value: WireValue | undefined): boolean => isWireText(value) && /^[0-9a-f]{8}$|^[0-9a-f]{64}$/.test(value);
const clearable = (value: WireValue | undefined, valid: (item: string) => boolean): boolean => value === undefined || value === null || isWireText(value) && valid(value);

const validChange = (input: WireObject): boolean => {
  if (input.op === "make") return keys(input, ["op", "text"]) && text(input.text, 2000);
  if (input.op === "from_feedback") return keys(input, ["op", "feedbackId"]) && typeof input.feedbackId === "number" && Number.isSafeInteger(input.feedbackId) && input.feedbackId > 0;
  if (input.op === "send" || input.op === "drop") return keys(input, ["op", "reportId"]) && reportId(input.reportId);
  if (input.op === "mode") return keys(input, ["op", "mode"]) && ["ask", "auto", "off"].includes(String(input.mode));
  if (input.op === "settings") return keys(input, ["op", "repository", "connectionId", "intakeUrl"], ["op"])
    && clearable(input.repository, (item) => /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/.test(item))
    && clearable(input.connectionId, (item) => item.length >= 1 && item.length <= 128)
    && clearable(input.intakeUrl, (item) => item.length <= 2048 && /^https:\/\/[^\s]+$/.test(item));
  return false;
};

const routes: Record<string, { readonly operation: "query" | "commit"; readonly path: ReportActionV1["path"]; readonly valid: (input: WireObject) => boolean }> = {
  "reports.read": { operation: "query", path: "/reports/read", valid: (input) => keys(input, ["reportId"], []) && (input.reportId === undefined || reportId(input.reportId)) },
  "reports.change": { operation: "commit", path: "/reports/change", valid: validChange },
};
export const REPORT_ACTIONS = Object.keys(routes);
export const reportOperation = (actionId: string): "query" | "commit" => routes[actionId]!.operation;

export const parseReportAction = (actionId: string, operation: string, value: WireValue | undefined): ReportActionV1 | undefined => {
  const route = routes[actionId];
  return route !== undefined && route.operation === operation && isWireObject(value) && route.valid(value) ? { kind: "reports", path: route.path, input: value } : undefined;
};

const answer = (value: unknown): CommandResponse => ({ status: 200, body: JSON.stringify(value) });
const missing = (): CommandResponse => ({ status: 404, body: JSON.stringify({ error: "not_found", message: "That report is not on this Mac." }) });
const needsWindow = (): CommandResponse => ({ status: 403, body: JSON.stringify({ error: "connect_window_required", message: "Sending reports, sending them on their own and choosing where they go take the Connect window on your Mac, or --confirm on a headless Connect." }) });

/**
 * Runs a reports route. Only the person reaches it, never a harness, a model
 * or a paired device. What lets text leave this Mac takes the window: a send,
 * auto mode and where reports go.
 */
export const handleReports = async (path: string, raw: string): Promise<CommandResponse> => {
  const reports = activeReports();
  if (reports === undefined) return { status: 503, body: JSON.stringify({ error: "reports_unavailable" }) };
  let parsed: WireValue | undefined;
  try { parsed = parseWireValue(JSON.parse(raw)); } catch { return { status: 400, body: JSON.stringify({ error: "invalid_reports_command" }) }; }
  if (!isWireObject(parsed) || !isWireObject(parsed.input)) return { status: 400, body: JSON.stringify({ error: "invalid_reports_command" }) };
  const input = parsed.input;
  const window = parsed.window === true;
  if (path === "/reports/read") {
    if (input.reportId === undefined) return answer({ schema: "ConnectReportsV1", ...reports.list() });
    const one = reports.show(String(input.reportId));
    return one === undefined ? missing() : answer({ schema: "ConnectReportV1", report: one });
  }
  if (path !== "/reports/change") return { status: 404, body: JSON.stringify({ error: "not_found" }) };
  if ((input.op === "send" || input.op === "settings" || input.op === "mode" && input.mode === "auto") && !window) return needsWindow();
  if (input.op === "make") return answer({ schema: "ConnectReportV1", report: reports.make(String(input.text)) });
  if (input.op === "from_feedback") { const made = reports.fromFeedback(input.feedbackId as number); return made === undefined ? { status: 404, body: JSON.stringify({ error: "not_found", message: "That feedback note is not on this Mac." }) } : answer({ schema: "ConnectReportV1", report: made }); }
  if (input.op === "drop") { const dropped = reports.drop(String(input.reportId)); return dropped === undefined ? missing() : answer({ schema: "ConnectReportV1", report: dropped }); }
  if (input.op === "send") {
    const sent = await reports.send(String(input.reportId));
    return "refused" in sent ? { status: 422, body: JSON.stringify({ error: "report_refused", message: sent.refused }) } : answer({ schema: "ConnectReportV1", report: sent });
  }
  if (input.op === "mode") return answer({ schema: "ConnectReportSettingsV1", settings: reports.setMode(input.mode as "ask" | "auto" | "off") });
  return answer({ schema: "ConnectReportSettingsV1", settings: reports.setSettings({ repository: input.repository as string | null | undefined, connectionId: input.connectionId as string | null | undefined, intakeUrl: input.intakeUrl as string | null | undefined }) });
};
