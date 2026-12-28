import { createHash } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { arch, homedir, release } from "node:os";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { BuiltToolFileV1 } from "../../contracts/built-tool-types.js";
import type { CommunityChangeV1, CommunityPackageV1, FeedbackNoteV1 } from "../../contracts/hosted-types.js";
import type { ControlStatusV1 } from "../../contracts/types.js";
import { catalogueFeed } from "../../packages/catalogue-feed.js";
import type { EnclavisAuthorityAdapter } from "../adapters/enclavis/enclavis-authority-adapter.js";
import { hostName } from "../host/computer-name.js";
import { connectVersion } from "../host/runtime-identity.js";
import { serviceLogDirectory } from "../lifecycle/connect-environment.js";
import { findBuiltTool } from "../persistence/built-tool-store.js";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";
import { listToolConnections } from "../persistence/tool-connection-store.js";
import { sendOutbound, type OutboundResponse } from "../upstream/http-request.js";
import type { CommandResponse } from "./connection-commands.js";

/**
 * The community catalogue and feedback Enclavis hosts (connect-hosted-services.v1,
 * F2 and F4). Reads and feedback go without a sign in; publish, unpublish and
 * report need one. A bearer goes only with a signed in account, and the
 * identity layer's 401 gets one refresh.
 */
type Parts = { readonly enclavis?: EnclavisAuthorityAdapter; readonly database?: DatabaseSync; readonly status?: () => Promise<ControlStatusV1>; readonly run: (path: string, raw: string) => Promise<CommandResponse | undefined> };

const SECRET = /AKIA[0-9A-Z]{16}|-----BEGIN [A-Z ]*PRIVATE KEY-----|Bearer\s+[A-Za-z0-9._~+/-]{16,}|gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,}|xox[abposr]-[A-Za-z0-9-]{10,}|sk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}|(?:sk|rk)_live_[A-Za-z0-9]{16,}|AIza[0-9A-Za-z_-]{35}|eyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}/g;
const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const UUID = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const escaped = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const homePath = (): RegExp => new RegExp(`${escaped(homedir())}[^\\s"'\`]*`, "g");
/* The Mac's name, without .local. A name too short or too common to mean this Mac is left alone. */
const macName = (): string | undefined => { const name = hostName(); return name !== undefined && name.length >= 4 ? name : undefined; };

/** Takes keys, tokens, emails, ids, home folder paths and this Mac's name out of one text. Running it twice changes nothing more. */
const redact = (text: string): string => {
  const name = macName();
  const out = text.replace(SECRET, "[key removed]").replace(EMAIL, "[email removed]").replace(UUID, "[id removed]").replace(homePath(), "[path removed]");
  return name === undefined ? out : out.replace(new RegExp(escaped(name), "gi"), "[this Mac]");
};
const scrub = (value: unknown): unknown => typeof value === "string" ? redact(value)
  : Array.isArray(value) ? value.map(scrub)
  : typeof value === "object" && value !== null ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, scrub(item)])) : value;

/** The last lines of the service's error log, at most 20. */
const errorLines = (): string[] => {
  const path = join(serviceLogDirectory(dataDirectory()), "connectd.error.log");
  try {
    const size = statSync(path).size; const length = Math.min(size, 16_384); const bytes = Buffer.alloc(length);
    const file = openSync(path, "r");
    try { readSync(file, bytes, 0, length, size - length); } finally { closeSync(file); }
    return bytes.toString("utf8").split("\n").filter((line) => line.trim() !== "").slice(-20).map((line) => line.slice(0, 300));
  } catch { return []; }
};

const appVersion = (): string => connectVersion().replace(/[^0-9A-Za-z.+_-]/g, "_").slice(0, 64) || "unknown";

/** What the person sees before they send a note, and exactly what goes when they keep it on. Counts, versions and error lines, redacted. */
const diagnostics = async (parts: Parts): Promise<Record<string, unknown>> => {
  const daemon = (await parts.status?.().catch(() => undefined))?.product.daemon;
  return scrub({
    app: appVersion(), os: process.platform === "darwin" ? "macOS" : process.platform, osVersion: release(), arch: arch(),
    account: parts.enclavis?.accountSnapshot().state ?? "unavailable", catalogueFeed: catalogueFeed()?.sequence ?? 0,
    ...(daemon === undefined ? {} : { service: daemon.status, ...(daemon.status === "degraded" ? { reason: daemon.reason } : {}), databaseVersion: daemon.diagnostics.database.schemaVersion, credentialStore: daemon.diagnostics.credentialStore.status, inventory: daemon.diagnostics.inventory }),
    recentErrors: errorLines(),
  }) as Record<string, unknown>;
};

const send = (url: string, method: "GET" | "POST" | "DELETE", body?: string, token?: string): Promise<OutboundResponse> => sendOutbound({
  url, method, timeoutMs: 15_000, overallTimeoutMs: 30_000, maximumBytes: 2 << 20, ...(body === undefined ? {} : { body }),
  headers: { accept: "application/json", ...(body === undefined ? {} : { "content-type": "application/json" }), ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) },
});
const field = (body: string, ...path: string[]): unknown => { try { let value: unknown = JSON.parse(body); for (const key of path) value = (value as Record<string, unknown> | null)?.[key]; return value; } catch { return undefined; } };
const identityRefused = (answer: OutboundResponse): boolean => answer.status === 401 && field(answer.body, "error", "code") === "unauthorized";

/** A signed in route: the account's token, and one refresh when the identity layer refuses it. Nothing when there is no sign in. */
const asAccount = async (enclavis: EnclavisAuthorityAdapter, url: string, method: "POST" | "DELETE", body?: string): Promise<OutboundResponse | undefined> => {
  const token = enclavis.accountSnapshot().state === "ready" ? await enclavis.accessToken() : undefined;
  if (token === undefined) return undefined;
  const first = await send(url, method, body, token);
  if (!identityRefused(first)) return first;
  const fresh = await enclavis.accessToken(true);
  return fresh === undefined ? undefined : send(url, method, body, fresh);
};

const ok = (value: unknown): CommandResponse => ({ status: 200, body: JSON.stringify(value) });
const plain = (message: string, status = 409): CommandResponse => ({ status, body: JSON.stringify({ error: "hosted_refused", message }) });
const WORDS: Readonly<Record<string, string>> = {
  sign_in_required: "Sign in to Enclavis first.", unauthorized: "Sign in to Enclavis again.",
  version_exists: "You already shared this version. Save a new version to share it again.",
  too_many_packages: "You have 100 tools in the community catalogue. Take one out first.",
  too_large: "This is too large to send.", invalid: "Enclavis did not accept what Connect sent.",
  secret_found: "Enclavis found what looks like a key or token, so it did not take it.",
  rate_limited: "You sent many in a short time. Try again in an hour.",
  unknown: "This tool is not in the community catalogue.", gone: "This tool was taken out of the community catalogue.",
  off: "Enclavis has turned this off for now.", unavailable: "Enclavis is not available now. Try again later.",
};
const refusedBy = (answer: OutboundResponse | undefined): CommandResponse => {
  if (answer === undefined) return plain(WORDS.sign_in_required!, 401);
  const code = field(answer.body, "status") ?? field(answer.body, "error", "code");
  return plain(typeof code === "string" && WORDS[code] !== undefined ? WORDS[code] : `Enclavis answered ${answer.status}. Try again later.`, answer.status === 401 ? 401 : 409);
};

/** The ids of packages this Mac published, so the list can offer to take them out. */
const stateFolder = (): string => join(dataDirectory(), "hosted");
const published = (): string[] => { try { const ids = (JSON.parse(readFileSync(join(stateFolder(), "community.json"), "utf8")) as { published?: unknown }).published; return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : []; } catch { return []; } };
const keepPublished = (ids: readonly string[]): void => { mkdirSync(stateFolder(), { recursive: true, mode: 0o700 }); writePrivateFile(stateFolder(), "community.json", JSON.stringify({ published: ids }), 0o600); };

const HEX = /^[0-9a-f]{64}$/;
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
const listed = (value: unknown): value is CommunityPackageV1 => isObject(value) && typeof value.id === "string" && ID.test(value.id) && typeof value.sha256 === "string" && HEX.test(value.sha256)
  && typeof value.name === "string" && Number.isSafeInteger(value.version) && typeof value.description === "string" && (value.class === "read" || value.class === "write") && typeof value.publisherName === "string" && typeof value.publishedAt === "string";

type Package = { readonly schema: "ConnectCommunityPackageV1"; readonly name: string; readonly version: number; readonly description: string; readonly class: "read" | "write"; readonly inputSchema: string; readonly source: string; readonly hosts: readonly string[]; readonly files: Readonly<Record<string, string>> };
const KEYS = ["schema", "name", "version", "description", "class", "inputSchema", "source", "hosts", "files"];
/** A fetched package, checked as the contract shapes it. */
const parsePackage = (text: string): Package | undefined => {
  let value: unknown;
  try { value = JSON.parse(text); } catch { return undefined; }
  if (!isObject(value) || !Object.keys(value).every((key) => KEYS.includes(key)) || value.schema !== "ConnectCommunityPackageV1") return undefined;
  const { name, version, description, inputSchema, source, hosts, files } = value;
  if (typeof name !== "string" || !/^[a-z0-9][a-z0-9_-]{0,63}$/.test(name) || !Number.isSafeInteger(version) || Number(version) < 1 || Number(version) > 1_000_000) return undefined;
  if (typeof description !== "string" || description.length < 1 || description.length > 500 || (value.class !== "read" && value.class !== "write") || typeof source !== "string") return undefined;
  if (typeof inputSchema !== "string" || inputSchema.length < 2 || inputSchema.length > 65_536 || !isObject(field(inputSchema))) return undefined;
  if (!Array.isArray(hosts) || hosts.length > 32 || !hosts.every((host) => typeof host === "string" && /^[A-Za-z0-9.-]{1,253}(:[0-9]{1,5})?$/.test(host))) return undefined;
  if (!isObject(files) || Object.keys(files).length > 64 || !Object.entries(files).every(([path, body]) => /^[A-Za-z0-9._/-]{1,200}$/.test(path) && !path.startsWith("/") && !path.split("/").includes("..") && typeof body === "string")) return undefined;
  return value as unknown as Package;
};

/** The first thing in a package that must not leave this Mac, and where it is. */
const leakIn = (pkg: Package): string | undefined => {
  const name = macName();
  const places: [string, string][] = [["the name", pkg.name], ["the description", pkg.description], ["the input", pkg.inputSchema], ["main.js", pkg.source], ["the hosts", pkg.hosts.join(" ")], ...Object.entries(pkg.files)];
  for (const [where, text] of places) {
    if (text.search(SECRET) >= 0) return `Connect found what looks like a key or token in ${where}.`;
    if (text.includes(homedir())) return `Connect found a folder path on this Mac in ${where}.`;
    if (name !== undefined && text.toLowerCase().includes(name.toLowerCase())) return `Connect found this Mac's name in ${where}.`;
  }
  return undefined;
};

/* One version as a community package: no connections, keys, ids or proposal record. A tool that uses connections names the services in needs.json, so whoever installs it connects their own. */
const packageOf = (database: DatabaseSync, name: string, version: number): Package | string => {
  const tool = findBuiltTool(database, name, version);
  if (tool === undefined) return "That version is not here any more.";
  if (tool.status !== "live") return "Make this version live before you share it.";
  const files = { ...tool.files };
  if (files["needs.json"] === undefined && tool.connections.length > 0) {
    const rows = listToolConnections(database);
    const needs: Record<string, { name: string; address: string; protocol: string }> = {};
    for (const use of tool.connections) {
      const row = rows.find((each) => each.connectionId === use.connectionId);
      let url: URL | undefined;
      try { url = row !== undefined && (row.protocol === "mcp" || row.protocol === "openapi" || row.protocol === "graphql") ? new URL(row.source) : undefined; } catch { url = undefined; }
      if (url === undefined || row === undefined) return `Connect cannot name the service ${use.alias} uses for others. Add a needs.json to the tool that names it, then share again.`;
      url.username = ""; url.password = ""; url.search = ""; url.hash = "";
      needs[use.alias] = { name: url.hostname.slice(0, 60), address: url.href, protocol: row.protocol };
    }
    files["needs.json"] = JSON.stringify(needs, null, 2);
  }
  return { schema: "ConnectCommunityPackageV1", name: tool.name, version: tool.version, description: tool.description, class: tool.class, inputSchema: tool.inputSchema, source: tool.source, hosts: tool.hosts.map((host) => new URL(host).host), files };
};

const community = async (parts: Parts, enclavis: EnclavisAuthorityAdapter, base: string, change: CommunityChangeV1): Promise<CommandResponse> => {
  const packages = `${base}/v1/connect/community/packages`;
  if (change.op === "install") {
    if (!ID.test(change.id) || !HEX.test(change.sha256)) return plain("That is not a package Connect can bring in.");
    const answer = await send(`${packages}/${change.id}`, "GET");
    if (answer.status !== 200) return refusedBy(answer);
    const digest = createHash("sha256").update(answer.body, "utf8").digest("hex");
    if (digest !== answer.headers["x-enclavis-package-sha256"] || digest !== change.sha256) return plain("What Enclavis sent does not match the tool's fingerprint, so Connect did not bring it in.");
    const pkg = parsePackage(answer.body);
    if (pkg === undefined) return plain("This is not a tool Connect can read, so Connect did not bring it in.");
    const file: BuiltToolFileV1 = {
      schema: "EnclavisBuiltToolV1", name: pkg.name.replaceAll("-", "_"), description: pkg.description.split(/\r?\n/)[0]!.slice(0, 200), inputSchema: JSON.parse(pkg.inputSchema) as unknown,
      source: pkg.source, hosts: [], class: pkg.class, connections: [], ...(Object.keys(pkg.files).length === 0 ? {} : { files: pkg.files }),
    };
    return (await parts.run("/built-tools/import", JSON.stringify({ text: JSON.stringify(file), agentId: change.agentId, message: `Brought in from Community tools${change.publisherName === undefined ? "" : `, shared by ${change.publisherName.replace(/[\p{Cc}]/gu, "")}`}` }))) ?? plain("Built tools are not available.", 503);
  }
  if (change.op === "publish") {
    if (parts.database === undefined) return plain("Built tools are not available.", 503);
    const pkg = packageOf(parts.database, change.name, change.version);
    if (typeof pkg === "string") return plain(pkg);
    const leak = leakIn(pkg);
    if (leak !== undefined) return plain(`${leak} Take it out, save a new version, then share it.`);
    const answer = await asAccount(enclavis, packages, "POST", JSON.stringify(pkg));
    const id = answer?.status === 201 ? field(answer.body, "package", "id") : undefined;
    if (typeof id !== "string") return refusedBy(answer);
    keepPublished([...published().filter((each) => each !== id), id]);
    return ok({ schema: "CommunityChangedV1", op: "publish", id });
  }
  if (!ID.test(change.id)) return plain("That is not a package in the community catalogue.");
  if (change.op === "unpublish") {
    const answer = await asAccount(enclavis, `${packages}/${change.id}`, "DELETE");
    if (answer?.status !== 200) return refusedBy(answer);
    keepPublished(published().filter((each) => each !== change.id));
    return ok({ schema: "CommunityChangedV1", op: "unpublish" });
  }
  const answer = await asAccount(enclavis, `${packages}/${change.id}/reports`, "POST", JSON.stringify({ reason: change.reason, ...(change.note === undefined || change.note.trim() === "" ? {} : { note: change.note }) }));
  return answer?.status === 200 || answer?.status === 201 ? ok({ schema: "CommunityChangedV1", op: "report" }) : refusedBy(answer);
};

/** A note to Enclavis, tied to the account when signed in. The note is redacted as its preview was. The identity layer's 401 gets one refresh, then the note goes without a bearer. */
const sendFeedback = async (enclavis: EnclavisAuthorityAdapter, base: string, note: FeedbackNoteV1): Promise<CommandResponse> => {
  if (note.text.trim() === "" || note.text.length > 8000) return plain("Write a note of at most 8,000 characters.");
  const diagnostics = note.diagnostics === undefined ? undefined : scrub(note.diagnostics);
  if (diagnostics !== undefined && Buffer.byteLength(JSON.stringify(diagnostics)) > 32_768) return plain("The diagnostics are too large to send. Turn them off and send the note.");
  const body = JSON.stringify({ text: redact(note.text), ...(note.category === undefined ? {} : { category: note.category }), ...(diagnostics === undefined ? {} : { diagnostics }), appVersion: appVersion() });
  const url = `${base}/v1/connect/feedback`;
  let token = enclavis.accountSnapshot().state === "ready" ? await enclavis.accessToken() : undefined;
  let answer = await send(url, "POST", body, token);
  if (token !== undefined && identityRefused(answer)) {
    token = await enclavis.accessToken(true);
    answer = await send(url, "POST", body, token);
    if (token !== undefined && identityRefused(answer)) { token = undefined; answer = await send(url, "POST", body); }
  }
  return answer.status === 201 ? ok({ schema: "FeedbackSentV1", as: token === undefined ? "anonymous" : "account" }) : refusedBy(answer);
};

export const handleHosted = async (path: string, raw: string, parts: Parts): Promise<CommandResponse | undefined> => {
  if (path !== "/hosted/community/read" && path !== "/hosted/community/change" && path !== "/hosted/feedback/preview" && path !== "/hosted/feedback/send") return undefined;
  const { enclavis } = parts;
  const base = enclavis?.accountSnapshot().deployment;
  if (enclavis === undefined || base === undefined) return plain("Enclavis is not set up on this Mac.", 503);
  const signedIn = enclavis.accountSnapshot().state === "ready";
  try {
    if (path === "/hosted/feedback/preview") { const { text } = JSON.parse(raw) as { readonly text?: string }; return ok({ schema: "FeedbackPreviewV1", diagnostics: await diagnostics(parts), signedIn, ...(text === undefined || text.trim() === "" ? {} : { text: redact(text.trim()) }) }); }
    if (path === "/hosted/feedback/send") return await sendFeedback(enclavis, base, JSON.parse(raw) as FeedbackNoteV1);
    if (path === "/hosted/community/change") return await community(parts, enclavis, base, JSON.parse(raw) as CommunityChangeV1);
    const asked = JSON.parse(raw) as { readonly q?: string; readonly offset?: number };
    const query = new URLSearchParams({ limit: "50", offset: String(asked.offset ?? 0), ...(asked.q === undefined || asked.q.trim() === "" ? {} : { q: asked.q.slice(0, 100) }) });
    const answer = await send(`${base}/v1/connect/community/packages?${query.toString()}`, "GET");
    if (answer.status !== 200) return refusedBy(answer);
    const mine = new Set(published());
    const found = field(answer.body, "packages");
    const next = field(answer.body, "nextOffset");
    return ok({ schema: "CommunityReadV1", packages: (Array.isArray(found) ? found.filter(listed) : []).map((item) => mine.has(item.id) ? { ...item, mine: true } : item), nextOffset: typeof next === "number" ? next : null, signedIn });
  } catch {
    return plain("Connect cannot reach Enclavis. Check the network and try again.", 503);
  }
};

const REASONS: readonly unknown[] = ["malware", "secret", "broken", "spam", "other"];
const CATEGORIES: readonly unknown[] = ["problem", "idea", "question", "other"];
const within = (item: unknown, most: number): item is string => typeof item === "string" && item.length >= 1 && item.length <= most;
const only = (value: Record<string, unknown>, keys: readonly string[]): boolean => Object.keys(value).every((key) => keys.includes(key));

/** One community change as the control document shapes it. */
export const parseCommunityChange = (value: unknown): CommunityChangeV1 | undefined => {
  if (!isObject(value)) return undefined;
  if (value.op === "install" && only(value, ["op", "id", "sha256", "agentId", "publisherName"]) && within(value.id, 64) && within(value.sha256, 64) && within(value.agentId, 256) && (value.publisherName === undefined || within(value.publisherName, 64))) return { op: "install", id: value.id, sha256: value.sha256, agentId: value.agentId, ...(value.publisherName === undefined ? {} : { publisherName: value.publisherName }) };
  if (value.op === "publish" && only(value, ["op", "name", "version"]) && within(value.name, 63) && Number.isSafeInteger(value.version) && Number(value.version) >= 1) return { op: "publish", name: value.name, version: Number(value.version) };
  if (value.op === "unpublish" && only(value, ["op", "id"]) && within(value.id, 64)) return { op: "unpublish", id: value.id };
  if (value.op === "report" && only(value, ["op", "id", "reason", "note"]) && within(value.id, 64) && REASONS.includes(value.reason) && (value.note === undefined || typeof value.note === "string" && value.note.length <= 1000)) return { op: "report", id: value.id, reason: value.reason as "other", ...(value.note === undefined ? {} : { note: value.note as string }) };
  return undefined;
};

/** One feedback note as the control document shapes it. A blank note is refused with words when it is sent. */
export const parseFeedbackNote = (value: unknown): FeedbackNoteV1 | undefined =>
  isObject(value) && only(value, ["text", "category", "diagnostics"]) && typeof value.text === "string" && value.text.length <= 8000 && (value.category === undefined || CATEGORIES.includes(value.category)) && (value.diagnostics === undefined || isObject(value.diagnostics)) ? value as unknown as FeedbackNoteV1 : undefined;
