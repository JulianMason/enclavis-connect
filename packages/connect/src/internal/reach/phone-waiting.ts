/*
 * What waits for the owner on this Mac, as the phone shows it: each Connect approval is one session
 * with one permission request, in its project. A harness's own ask held while the phone remote is on
 * is a permission request of that harness's session, so its row shows the waiting dot and opens to
 * the ask; when the harness does not list that session, the ask is a session of its own under the
 * harness's logo. A reply is never a new path: it becomes the same
 * invocations.resume envelope the window sends, through the phone door's control path and its
 * passkey check. A harness's own question for the person, such as Droid's, is one session with one
 * form, and its answer goes to the same place as an answer in the window. See docs/design/phone-remote.md.
 */
import type { DatabaseSync } from "node:sqlite";
import { homedir } from "node:os";
import { setTimeout as delay } from "node:timers/promises";
import type { HarnessQuestionV1, WaitingDecisionV1, WaitingItemV1 } from "../../contracts/types.js";
import { answerHarnessQuestion, harnessQuestions } from "../agents/harness-questions.js";
import { askWants, HARNESS_TOOL_SCHEMA } from "../agents/harness-tool-gate.js";
import { listWaitingItems, waitingReply } from "../control/waiting-items.js";
import { PhoneRefusal, type PhoneDriver, type WireItem } from "./phone-wire.js";

/** The door's control path: the passkey check, then the control action. A yes to a harness's own ask always needs the passkey, as any harness permission from the phone does. */
export type PhoneResume = (deviceId: string, envelope: WireItem, harnessAsk: boolean) => Promise<{ readonly status: number; readonly body: string }>;
/** The name of a harness session the phone lists, by its wire id, when a harness on this Mac knows it. */
export type PhoneSessionName = (wireId: string, signal: AbortSignal) => Promise<string | undefined>;

const prefix = "ses_wait";
const harnessKeys: Readonly<Record<string, string>> = { "Claude Code": "claude", Codex: "codex", OpenCode: "opencode", Pi: "pi" };
const zero = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } };
const requestPrefix = "per_wait";
const sessionOf = (id: string): string => `${prefix}${id.slice(0, 32)}`;
const requestOf = (id: string): string => `${requestPrefix}${id.slice(0, 32)}`;
const questionOf = (id: string): string => `${prefix}q${id}`;
const formOf = (id: string): string => `que_wait${id}`;
const refused = (): never => { throw new PhoneRefusal(403, "phone_not_allowed", "Answer this ask with Allow or Deny."); };

/** A harness's own ask: what it wants to do, the command or file, the folder, and its session. */
interface Ask { readonly wants: string; readonly preview: string; readonly folder: string; readonly session: string }
interface Shown { readonly item: WaitingItemV1; readonly directory: string; readonly projectID: string; readonly action: string; readonly ask?: Ask; title: string; harnessSession?: string; archived?: number }
interface Asked { readonly question: HarnessQuestionV1; readonly directory: string; readonly projectID: string; archived?: number }

const askOf = (item: WaitingItemV1, raw: string | null | undefined): Ask | undefined => {
  let address: Record<string, unknown>;
  try { address = JSON.parse(raw ?? "") as Record<string, unknown>; } catch { return undefined; }
  if (item.kind !== "harness_ask" || address.schema !== HARNESS_TOOL_SCHEMA) return undefined;
  const said = (value: unknown): string => typeof value === "string" ? value : "";
  return { wants: askWants(said(address.tool), said(address.kind)), preview: said(address.preview), folder: said(address.folder) || "this folder", session: said(address.session) };
};

export const createWaitingDriver = (database: DatabaseSync, projects: (signal: AbortSignal) => Promise<WireItem[]>, resume: PhoneResume, sessionName: PhoneSessionName = async () => undefined): PhoneDriver => {
  /** Every item seen, so an answered one still opens; it moves to the archive once it no longer waits. */
  const seen = new Map<string, Shown>();
  const asked = new Map<string, Asked>();
  /**
   * The projects, asked of OpenCode in the background. The list never waits on a slow OpenCode: a
   * new ask waits at most a few seconds for its project, then shows under the home folder.
   */
  let known: WireItem[] = [];
  let asking: Promise<void> | undefined;
  const learn = (signal: AbortSignal): Promise<void> => asking ??= projects(signal).then((found) => { known = found; }, () => undefined).finally(() => { asking = undefined; });

  const placed = (folder: string | null | undefined): { readonly directory: string; readonly projectID: string } => {
    const project = known.find((candidate) => String(candidate.canonical).split("/").at(-1) === folder);
    return { directory: String(project?.canonical ?? homedir()), projectID: String(project?.id ?? "global") };
  };
  /** The items and the questions waiting now, each placed in the project whose folder the harness worked in. */
  const read = async (signal: AbortSignal): Promise<Shown[]> => {
    const items = listWaitingItems(database); const questions = harnessQuestions();
    if (items.some((item) => !seen.has(sessionOf(item.id))) || questions.some((question) => !asked.has(questionOf(question.id)))) await Promise.race([learn(signal), delay(5_000, undefined, { signal }).catch(() => undefined)]);
    const now = Date.now();
    for (const question of questions) if (!asked.has(questionOf(question.id))) asked.set(questionOf(question.id), { question, ...placed(question.folder) });
    const open = new Set(questions.map((question) => questionOf(question.id)));
    for (const [id, each] of asked) { if (!open.has(id)) each.archived ??= now; if (each.archived !== undefined && now - each.archived > 3_600_000) asked.delete(id); }
    const naming: Promise<void>[] = [];
    for (const item of items) {
      if (seen.has(sessionOf(item.id))) continue;
      const row = database.prepare("SELECT resource_address AS address, json_extract(resource_address, '$.folder') AS folder, json_extract(resource_address, '$.tool') AS tool FROM invocations WHERE invocation_id = ?").get(item.id) as { address: string | null; folder: string | null; tool: string | null } | undefined;
      const ask = askOf(item, row?.address);
      // The header names the harness session the ask came from, as the session list does; the ask itself is in the dock.
      const shown: Shown = { item, ...placed(row?.folder), action: String(row?.tool ?? item.tool).toLowerCase(), ...(ask === undefined ? {} : { ask }), title: ask === undefined ? item.summary : `${item.harness} in ${ask.folder}` };
      seen.set(sessionOf(item.id), shown);
      const harness = harnessKeys[item.harness];
      if (ask !== undefined && harness !== undefined && ask.session !== "" && ask.session !== "none") {
        const harnessSession = `ses.${harness}.${ask.session}`;
        naming.push(Promise.race([sessionName(harnessSession, signal).catch(() => undefined), delay(3_000, undefined, { signal }).catch(() => undefined)]).then((name) => { if (name) Object.assign(shown, { title: name, harnessSession }); }));
      }
    }
    await Promise.all(naming);
    const waiting = new Set(items.map((item) => sessionOf(item.id)));
    for (const shown of seen.values()) if (!waiting.has(sessionOf(shown.item.id))) shown.archived ??= now;
    // The newest hundred answered asks stay to open; older ones go.
    const answered = [...seen.entries()].filter(([, shown]) => shown.archived !== undefined).sort(([, left], [, right]) => right.archived! - left.archived!);
    for (const [id] of answered.slice(100)) seen.delete(id);
    return [...seen.values()];
  };
  const found = async (sessionId: string, signal: AbortSignal): Promise<Shown> => {
    const shown = seen.get(sessionId) ?? (await read(signal)).find((each) => sessionOf(each.item.id) === sessionId);
    if (shown === undefined) throw new PhoneRefusal(404, "phone_not_found", "That ask is not on this Mac.");
    return shown;
  };
  /** The session the phone shows the ask in: the harness's own session when it lists it. */
  const shownIn = (shown: Shown): string => shown.harnessSession ?? sessionOf(shown.item.id);
  const sessionInfo = ({ item, directory, projectID, title, archived }: Shown): WireItem => {
    const at = Date.parse(item.createdAt);
    return { id: sessionOf(item.id), projectID, cost: 0, tokens: zero, title, metadata: { harness: harnessKeys[item.harness] ?? "connect" }, location: { directory }, time: { created: at, updated: archived ?? at, ...(archived === undefined ? {} : { archived }) } };
  };
  const askedInfo = ({ question, directory, projectID, archived }: Asked): WireItem => {
    const at = Date.parse(question.createdAt);
    return { id: questionOf(question.id), projectID, cost: 0, tokens: zero, title: `${question.harness} asks: ${question.questions[0]?.question ?? "a question"}`.slice(0, 200), metadata: { harness: harnessKeys[question.harness] ?? "connect" }, location: { directory }, time: { created: at, updated: archived ?? at, ...(archived === undefined ? {} : { archived }) } };
  };
  const askedForm = ({ question }: Asked): WireItem => ({
    id: formOf(question.id), sessionID: questionOf(question.id), title: question.questions[0]?.topic ?? "A question", metadata: { kind: "question" },
    fields: question.questions.map((each, index) => ({
      key: `q${index}`, ...(each.topic === undefined ? {} : { title: each.topic }), description: each.question, type: "string", required: true,
      options: each.options.map((option) => ({ value: option.label, label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })), custom: true,
    })),
  });
  const askedOf = async (sessionId: string, signal: AbortSignal): Promise<Asked | undefined> => {
    if (!sessionId.startsWith(`${prefix}q`)) return undefined;
    if (!asked.has(sessionId)) await read(signal);
    return asked.get(sessionId);
  };
  /** A harness's ask says what it wants in words, and shows the command or file on its own line, as OpenCode shows a pattern. */
  const permissionOf = ({ item, action, ask, harnessSession }: Shown): WireItem => ({
    id: requestOf(item.id), sessionID: harnessSession ?? sessionOf(item.id), action, resources: ask?.preview ? [ask.preview] : [], save: [],
    message: ask === undefined ? item.summary : `${item.harness} wants to ${ask.wants} in ${ask.folder}`,
    metadata: { harness: harnessKeys[item.harness] ?? "connect", harnessLabel: item.harness, ...(item.expiresAt === undefined ? {} : { expiresAt: Date.parse(item.expiresAt) }) },
  });

  return {
    harness: "waiting",
    owns: (id) => id.startsWith(prefix),
    holds: (requestId) => requestId.startsWith(requestPrefix),
    projects: async () => [],
    sessions: async (signal) => [...(await read(signal)).filter((shown) => shown.harnessSession === undefined).map(sessionInfo), ...[...asked.values()].map(askedInfo)],
    active: async () => [],
    session: async (sessionId, signal) => { const question = await askedOf(sessionId, signal); return question === undefined ? sessionInfo(await found(sessionId, signal)) : askedInfo(question); },
    messages: async () => [],
    create: refused, prompt: refused, interrupt: async () => undefined, busy: async () => false, revert: refused,
    diff: async () => [],
    permissions: async (signal) => (await read(signal)).filter((shown) => shown.archived === undefined).map((shown) => ({ directory: shown.directory, item: permissionOf(shown) })),
    reply: refused,
    decide: async (deviceId, sessionId, requestId, decision, presence, signal) => {
      const shown = await found(`${prefix}${requestId.slice(requestPrefix.length)}`, signal);
      if (shownIn(shown) !== sessionId) throw new PhoneRefusal(404, "phone_not_found", "That ask was already answered.");
      // The phone never remembers an answer, so it offers no "Allow always".
      if (decision === "always") throw new PhoneRefusal(403, "phone_not_allowed", "Allow always is only in the Connect window.");
      const answer: WaitingDecisionV1 = decision === "reject" ? "deny" : "once";
      const envelope = waitingReply(listWaitingItems(database), shown.item.id, answer);
      if ("refused" in envelope) throw new PhoneRefusal(409, "phone_not_waiting", envelope.refused === "not_waiting" ? "That ask no longer waits. It was answered or went back to the harness." : "That answer is not offered for this ask.");
      let assertion: unknown;
      if (presence !== undefined) { try { assertion = JSON.parse(Buffer.from(presence, "base64url").toString("utf8")); } catch { assertion = null; } }
      const answered = await resume(deviceId, { ...envelope, ...(assertion === undefined ? {} : { presence: assertion }) }, shown.item.kind === "harness_ask");
      if (answered.status >= 200 && answered.status < 300) return [204];
      let value: unknown;
      try { value = JSON.parse(answered.body); } catch { value = { error: { code: "control_failed", message: "Connect could not do that." } }; }
      return [answered.status, value];
    },
    forms: async (signal) => { await read(signal); return [...asked.values()].filter((each) => each.archived === undefined).map((each) => ({ directory: each.directory, item: askedForm(each) })); },
    answer: async (sessionId, formId, answer, signal) => {
      const question = await askedOf(sessionId, signal);
      if (question === undefined || formOf(question.question.id) !== formId) throw new PhoneRefusal(404, "phone_not_found", "That question is not on this Mac.");
      const given = answer === undefined ? undefined : question.question.questions.map((_, index) => { const value = answer[`q${index}`]; return (Array.isArray(value) ? value.map(String).join(", ") : String(value ?? "")).trim().slice(0, 4_000); });
      if (given !== undefined && given.some((each) => each.length === 0)) throw new PhoneRefusal(400, "phone_bad_request", "Answer each question.");
      const result = answerHarnessQuestion(question.question.id, given);
      if (result === "not_waiting") throw new PhoneRefusal(409, "phone_not_waiting", "That question no longer waits. It was answered, or the harness stopped waiting.");
      if (result === "not_matching") throw new PhoneRefusal(400, "phone_bad_request", "Answer each question.");
    },
    catalog: async () => ({ models: [], model: null, providers: [], agents: [] }),
    /** Looks each second while a phone listens: a new ask shows at once, an answered one leaves the list. */
    events: async (emit, signal) => {
      void learn(signal);
      const told = new Set<string>();
      while (!signal.aborted) {
        for (const shown of await read(signal)) {
          const id = sessionOf(shown.item.id);
          if (shown.archived === undefined && !told.has(id)) {
            told.add(id);
            const session = sessionInfo(shown);
            if (shown.harnessSession === undefined) emit("session.created", { sessionID: id, projectID: shown.projectID, location: session.location as WireItem, slug: "", version: "", title: shown.title, metadata: session.metadata as WireItem }, shown.directory);
            emit("permission.asked", permissionOf(shown), shown.directory);
          } else if (shown.archived !== undefined && told.delete(id)) {
            emit("permission.replied", { sessionID: shownIn(shown), requestID: requestOf(shown.item.id) }, shown.directory);
            if (shown.harnessSession === undefined) emit("session.archived", { sessionID: id }, shown.directory);
          }
        }
        for (const each of asked.values()) {
          const id = questionOf(each.question.id);
          if (each.archived === undefined && !told.has(id)) {
            told.add(id);
            const session = askedInfo(each);
            emit("session.created", { sessionID: id, projectID: each.projectID, location: session.location as WireItem, slug: "", version: "", title: session.title, metadata: session.metadata as WireItem }, each.directory);
            emit("form.created", { form: askedForm(each) }, each.directory);
          } else if (each.archived !== undefined && told.delete(id)) {
            emit("form.replied", { id: formOf(each.question.id), sessionID: id, answer: {} }, each.directory);
            emit("session.archived", { sessionID: id }, each.directory);
          }
        }
        await delay(1_000, undefined, { signal }).catch(() => undefined);
      }
    },
  };
};
