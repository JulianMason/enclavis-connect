import { isSea } from "node:sea";
import { sendOutbound } from "../upstream/http-request.js";
import { apiOf } from "../../catalogue/webhook-registration.js";
import { fingerprintMarker } from "./report-body.js";
import type { ReportRowV1 } from "./report-store.js";

/** What one send did: filed or found an issue, commented on it, or must wait. */
export type SendOutcomeV1 =
  | { readonly kind: "sent"; readonly commented: boolean; readonly number?: number; readonly url?: string }
  | { readonly kind: "wait"; readonly reason: string; readonly waitMs?: number };

/** One place reports go. GitHub issues, or an https intake address that takes the same JSON. */
export interface ReportTransportV1 { readonly to: "github" | "intake"; send(report: ReportRowV1, osName: string): Promise<SendOutcomeV1> }

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const json = (text: string): any => { try { return JSON.parse(text); } catch { return undefined; } };

/**
 * GitHub's documented wait for a 403 or 429: retry-after when it is given,
 * else the reset time when no calls remain, else one minute doubled per try.
 * https://docs.github.com/en/rest/using-the-rest-api/rate-limits-for-the-rest-api
 */
export const gitHubWait = (status: number, headers: Readonly<Record<string, string>>, body: string, tries: number, now: number): number | undefined => {
  if (status !== 403 && status !== 429) return undefined;
  const after = Number(headers["retry-after"]);
  if (headers["retry-after"] !== undefined && Number.isFinite(after) && after >= 0) return after * 1000;
  if (headers["x-ratelimit-remaining"] === "0" && Number.isFinite(Number(headers["x-ratelimit-reset"]))) return Math.max(Number(headers["x-ratelimit-reset"]) * 1000 - now, 1000);
  if (status === 429 || /rate limit/i.test(body)) return 60_000 * 2 ** tries;
  return undefined;
};

const seenAgain = (report: ReportRowV1): string => `Seen again. Count: ${report.seenCount}. Versions: ${report.versions.join(", ")}.`;

/** Files on the named repository with a GitHub connection's key, one call at a time with a second between writes. */
export const gitHubTransport = (repository: string, token: () => Promise<string | undefined>, now: () => number): ReportTransportV1 => ({
  to: "github",
  send: async (report, osName) => {
    const key = await token();
    if (key === undefined) return { kind: "wait", reason: "no GitHub key" };
    const { base, checked } = apiOf("github");
    const call = async (method: "GET" | "POST", path: string, body?: object) => {
      const answer = await sendOutbound({
        url: `${base}${path}`, method,
        headers: { authorization: `Bearer ${key}`, accept: "application/vnd.github+json", "x-github-api-version": "2026-03-10", "user-agent": "Enclavis-Connect", ...(body === undefined ? {} : { "content-type": "application/json; charset=utf-8" }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        timeoutMs: 10_000, overallTimeoutMs: 20_000, maximumBytes: 2_097_152, quiet: true,
        ...(checked ? { requireCheckedAddress: "when_direct" as const } : {}),
      });
      const waitMs = gitHubWait(answer.status, answer.headers, answer.body, report.tries, now());
      return { status: answer.status, json: json(answer.body), waitMs };
    };
    const failed = (step: string, answer: { status: number; waitMs: number | undefined }): SendOutcomeV1 =>
      ({ kind: "wait", reason: answer.waitMs === undefined ? `${step} answered ${answer.status}` : `${step} was rate limited`, ...(answer.waitMs === undefined ? {} : { waitMs: answer.waitMs }) });
    let issue = report.issueNumber;
    if (issue === undefined) {
      const query = `"${fingerprintMarker(report.fingerprint)}" repo:${repository} is:issue is:open in:body`;
      const found = await call("GET", `/search/issues?q=${encodeURIComponent(query)}&per_page=1`);
      if (found.status !== 200) return failed("search", found);
      issue = typeof found.json?.items?.[0]?.number === "number" ? found.json.items[0].number : undefined;
    }
    if (issue === undefined) {
      const made = await call("POST", `/repos/${repository}/issues`, { title: report.title, body: report.body, labels: ["connect-report", `component:${report.component}`, `platform:${osName}`] });
      if (made.status !== 201) return failed("create", made);
      await pause(1000);
      return { kind: "sent", commented: false, number: made.json?.number, url: made.json?.html_url };
    }
    const comment = await call("POST", `/repos/${repository}/issues/${issue}/comments`, { body: seenAgain(report) });
    if (comment.status !== 201) return failed("comment", comment);
    await pause(1000);
    return { kind: "sent", commented: true, number: issue };
  },
});

/** Posts the same JSON to the owner's https intake address. A scratch build may use loopback. */
export const intakeTransport = (address: string): ReportTransportV1 => ({
  to: "intake",
  send: async (report) => {
    const loopback = !isSea() && /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?\//.test(address);
    const fenced = /```json\n([\s\S]*)\n```/.exec(report.body)?.[1];
    const answer = await sendOutbound({
      url: address, method: "POST",
      headers: { "content-type": "application/json; charset=utf-8", "user-agent": "Enclavis-Connect" },
      body: JSON.stringify({ schema: "connect-report/v1", kind: report.status === "sent" ? "repeat" : "report", fingerprint: report.fingerprint, title: report.title, markdown: report.body, report: fenced === undefined ? null : json(fenced), seenCount: report.seenCount, versions: report.versions }),
      timeoutMs: 10_000, overallTimeoutMs: 20_000, maximumBytes: 65_536, quiet: true,
      ...(loopback ? {} : { requireCheckedAddress: true as const }),
    });
    if (answer.status < 200 || answer.status > 299) return { kind: "wait", reason: `intake answered ${answer.status}` };
    return { kind: "sent", commented: report.status === "sent" };
  },
});
