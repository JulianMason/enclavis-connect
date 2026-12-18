import { execFile } from "node:child_process";
import { constants, createReadStream, existsSync, lstatSync, statSync } from "node:fs";
import { open, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { createInterface } from "node:readline";
import type { DatabaseSync } from "node:sqlite";
import { createZstdDecompress } from "node:zlib";
import { openForeignReadOnly } from "../persistence/foreign-database.js";
import { harnessNotes, privateAction, promptMarker, sessionMarker } from "./memory-mode.js";
import { redactSecrets } from "./memory-redact.js";

/** One person message from past history, with every answer text that followed it. */
export interface PastTurn { readonly at: string; readonly user: string; readonly assistant: string }
/** One past session as live capture would have seen it: the person's words and the answer text only. */
export interface PastSession {
  /** One source cannot safely assign turns from different folders to its first folder. */
  readonly moved?: boolean;
  readonly sessionId: string | undefined;
  readonly folder: string | undefined;
  /** Another agent's helper session, not the person's own. Never read. */
  readonly helper: boolean;
  /** A privacy marker, or a private mailbox operation in agent-readable history. */
  readonly marked: boolean;
  readonly end?: string | undefined;
  readonly turns: readonly PastTurn[];
}

/** Where each harness keeps its history on this Mac. Read only; nothing here ever writes there. */
export interface PastHomes { readonly claude: string; readonly codex: string; readonly opencode: string }
export const pastHomes = (): PastHomes => ({
  claude: process.env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude"),
  codex: process.env.CODEX_HOME ?? join(homedir(), ".codex"),
  opencode: join(process.env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "opencode", "opencode.db"),
});

type Loose = { readonly [key: string]: unknown };
const isLoose = (value: unknown): value is Loose => typeof value === "object" && value !== null && !Array.isArray(value);
const textIn = (content: unknown, types: readonly string[]): string => typeof content === "string" ? content
  : Array.isArray(content) ? content.flatMap((part) => isLoose(part) && types.includes(String(part.type)) && typeof part.text === "string" ? [part.text] : []).join("\n") : "";
const isoOf = (value: unknown): string | undefined => {
  const at = typeof value === "number" ? new Date(value) : typeof value === "string" ? new Date(value) : undefined;
  return at === undefined || Number.isNaN(at.getTime()) ? undefined : at.toISOString();
};
const codexInstructions = /^#\s*AGENTS\.md instructions\b/i;

// Before dispatch there may be nothing but the person's words. Recognize explicit
// privacy instructions, labelled correspondence and drafts held back from sending.
// Neither "draft" nor "private" alone (e.g. a private method) is a signal.
const draftContext = () => ({ drafting: false, restricted: false });
const draftingVerb = /\b(?:draft(?:s|ed|ing)?|(?:compos|prepar)(?:e[ds]?|ing)|writes?|writing|wrote|written)\b/i;
const subjectBoundary = /\b(?:about|of|on|for|from|with|in|to|regarding|but|that|then)\b/i;
function* draftRequests(text: string) {
  // Preserve the original checks, then read across balanced asides such as
  // “Prepare (for Design and Review) a private update”.
  yield* text.split(draftingVerb).slice(1);
  let depth = 0, from = 0;
  const parts: string[] = [];
  for (const match of text.matchAll(/[()]/g)) {
    if (match[0] === "(") {
      if (depth++ === 0) parts.push(text.slice(from, match.index));
    } else if (depth && --depth === 0) from = match.index + 1;
  }
  if (depth) parts.pop(); // Leave an unmatched opening and its suffix intact.
  if (parts.length) {
    parts.push(text.slice(from));
    yield* parts.join(" ").replace(/ +/g, " ").split(draftingVerb).slice(1);
  }
}
const draftedObject = (request: string): string => {
  const clause = request.split(/[.!?;:()]/, 1)[0]!;
  let object = clause.replace(/^,? (?:for|to) /i, "");
  if (object !== clause) {
    // Skip a leading recipient, including articles governed by prepositions
    // (“the head of the Design team”), up to the requested object (“a private update”).
    const words = object.split(" ");
    for (let i = 1; i < words.length; i++) {
      const previous = words[i - 1]!;
      if (subjectBoundary.test(previous) || /^(?:and|or)$/i.test(previous)) continue;
      const word = words[i]!;
      const determiner = /^(?:a|an|the|this|that|some)$/i.test(word);
      if (!determiner && !/^(?:public|private|confidential|secret)$/i.test(word)) continue;
      object = words.slice(determiner ? i + 1 : i).join(" ");
      break;
    }
  }
  return object.split(subjectBoundary, 1)[0]!.trim();
};
// Bind the limit to the audience before allowing a reference to the draft.
// “Limit the update for Design to 100 words” limits content, not its audience.
const audienceTerm = "(?:access|audience|recipients?|visibility|distribution|circulation|sharing|readership)";
const limitVerb = "(?:restrict|limit|confine)";
// Allow compound owners and modifiers, but stop both before “for” or “to”:
// “limit text for this update’s intended audience” limits text, not the audience.
const audienceWord = String.raw`(?!(?:${limitVerb}|for|to) )[\p{L}\p{M}\p{N}]+`;
const audienceOwner = String.raw`(?:${audienceWord} )*${audienceWord}(?:['’]s|s['’])`;
const audienceModifiers = String.raw`(?:(?!(?:and|or|of|on|about|with|in|from|by|at|that|then) )${audienceWord} )*`;
const limitAudience = new RegExp(String.raw`\b${limitVerb} (?:${audienceOwner} )?${audienceModifiers}${audienceTerm} (?=for |of |on |to )`, "iu");
// “Limit who can read” restricts people even without a named destination.
// “Limit text for those who can read” restricts the text instead.
const authorized = "(?:allowed|permitted|authori[sz]ed) to";
const entitlement = "(?:permission|authori[sz]ation) to";
const permission = `(?:can|may|should|will|(?:is|are) ${authorized}|(?:has|have) ${entitlement})`;
const audienceAction = "(?:reads?|receives?|sees?|views?|access(?:es)?)";
// Exclusivity can modify access itself even when the subject names ordinary recipients.
const accessNoun = "(?:read )?access";
const exclusiveAccess = new RegExp(String.raw`\b(?:has|have) (?:exclusive|sole) ${accessNoun}\b`, "i");
const accessPredicate = `(?:${permission} (?:${audienceAction}|have ${accessNoun})|(?:has|have) ${accessNoun})`;
const limitWho = new RegExp(String.raw`\b${limitVerb} who (?:${accessPredicate}|${audienceAction})\b`, "i");
const audienceException = "(?:no one|nobody|none) (?:except(?: for)?|but|other than|apart from|besides)";
const exclusivePermission = new RegExp(String.raw`^(?:(?:only|${audienceException}) .+|.+ alone) ${accessPredicate}\b`, "i");
// “No one else” is the subject itself, with no named audience before the permission.
const noOtherReader = new RegExp(String.raw`\b(?:no one|nobody) else ${accessPredicate}\b`, "i");
// In “Design and Review are the only ones authorized to read”, the audience comes first.
const soleAudience = "(?:is|are) the only (?:ones?|people|persons?|users?|agents?|teams?|groups?|recipients?|readers?)";
const solePermission = new RegExp(String.raw`\b${soleAudience} (?:(?:${authorized}|with ${entitlement}) ${audienceAction}|with ${accessNoun}|(?:who|that) ${accessPredicate})\b`, "i");
const exclusivity = "(?:only|solely|exclusively)";
const audienceModal = "(?:can|could|may|might|must|should|will|would|shall)";
const audiencePerfect = "(?:has|have|had)";
const audienceBe = "(?:is|are|was|were)";
const audienceTime = "(?:currently|now|presently|still|then|temporarily)";
const audienceAuxiliary = `(?:${audienceBe}|${audiencePerfect} been|${audienceModal} be)`;
const audienceLink = `(?:${audienceAuxiliary}(?: ${audienceTime})?|${audiencePerfect} ${audienceTime} been|${audienceModal} ${audienceTime} be)(?: being)?`;
const restrictionEmphasis = "(?:(?:strictly|expressly|explicitly|tightly) )?";
const restrictionTarget = `(?:(?:restricted|limited|confined|exclusive)(?: ${exclusivity})? to|reserved(?: ${exclusivity})? for)`;
// Providing access does not by itself exclude other recipients.
const availability = "(?:(?:made )?available|open|granted|provided|given)";
const auxiliaryExclusion = new RegExp(String.raw`\b(${audienceModal}|${audiencePerfect}|${audienceBe}) ${exclusivity} (be|been|being) (?=${availability} to )`, "gi");
const exclusiveAvailability = `(?:${availability} ${exclusivity} to|${exclusivity} ${availability} to|${availability} to ${exclusivity}|made ${exclusivity} available to)`;
const audienceRestriction = String.raw`${restrictionEmphasis}(?:${restrictionTarget}|${exclusiveAvailability}) \S`;
const limitedAudience = new RegExp(String.raw`\b${audienceTerm} (?:${audienceLink} )?${audienceRestriction}`, "i");
const audienceReference = new RegExp(String.raw`\b${audienceTerm} (?:for|of|on|to) `, "i");
const indirectRestriction = new RegExp(String.raw`\b${audienceLink} ${audienceRestriction}`, "i");
// A trailing “only” needs a recipient between “to” and the end of this clause.
const directAvailability = new RegExp(String.raw`\b${audienceTerm} (?:${audienceLink} )?${availability} to \S+ `, "i");
const indirectAvailability = new RegExp(String.raw`\b${audienceLink} ${availability} to \S+ `, "i");
const exclusiveAudience = (raw: string): boolean => {
  // Keep “to: Design” or “with: Review” together before splitting clauses.
  const text = raw.replace(/\b(to|with|reserved for) ?[:,] ?(?=[^\s.!?;:,])/gi, "$1 ")
    .replace(auxiliaryExclusion, "$1 $2 only "); // Keep “will be”, “has been” and “is being” together for the audience checks.
  if (limitWho.test(text) || limitedAudience.test(text) || exclusiveAccess.test(text)) return true;
  if (!/\b(?:only|alone|solely|exclusive(?:ly)?|no one|nobody|none|restrict(?:ed)?|limit(?:ed)?|confined?|reserved for)\b/i.test(text)) return false;
  for (const part of text.split(/[.!?;:]/)) {
    // Scan each suffix once. The object reference need not name a known type of draft.
    const limit = limitAudience.exec(part);
    if (limit && /\bto \S/i.test(part.slice(limit.index + limit[0].length))) return true;
    // Bind “only” to the audience or sharing action, not “Reply only READY”.
    const clause = part.trim().replace(/\b(?:solely|exclusively)\b/gi, "only");
    const reference = audienceReference.exec(clause);
    const suffix = reference && clause.slice(reference.index + reference[0].length);
    if (suffix && indirectRestriction.test(suffix)) return true;
    if (/(?:^|\b(?:and|with|to) )(?:no one|nobody) else$/i.test(clause)) return true;
    if (/\b(?:only for|for only) \S/i.test(clause)) return true;
    if (/ only$/i.test(clause) && (/\bfor \S/i.test(clause) || directAvailability.test(clause) ||
      (suffix && indirectAvailability.test(suffix)))) return true;
    if (exclusivePermission.test(clause) || solePermission.test(clause) || noOtherReader.test(clause)) return true;
    if (/^only (?:with|to) \S/i.test(clause)) return true;
    const action = /\b(only )?(?:share|send|show|forward|disclose|deliver|circulate|distribute|(?:grant|provide|give) (?:read )?access)\b/i.exec(clause);
    if (!action) continue;
    const target = clause.slice(action.index + action[0].length);
    if (!/\b(?:with|to) \S/i.test(target)) continue;
    if (action[1] || /\b(?:only (?:with|to)|(?:with|to) only) \S| only$/i.test(target)) return true;
  }
  return false;
};
const privateProse = (raw: string, context: ReturnType<typeof draftContext>): boolean => {
  const normalized = raw.normalize("NFKC").replace(/\p{Cf}/gu, "");
  const plain = (value: string) => value.replace(/[\s*_`\p{Pd}]+/gu, " ").trim();
  const text = plain(normalized);
  context.drafting ||= draftingVerb.test(text);
  // Both instructions and labels can precede the draft they restrict.
  context.restricted ||= /\b(?:(?:do not|don['’]t|never|not to) (?:send|post|publish|deliver|share)|privately|in private|for .{1,60} eyes only)\b/i.test(text);
  context.restricted ||= exclusiveAudience(text);
  if (/\b(?:private|confidential|secret)\b/i.test(text)) {
    // Inspect each request independently. Subject matter such as “about a private
    // method” does not set the privacy level of a public update.
    for (const request of draftRequests(text)) {
      const object = draftedObject(request);
      const modifier = /\b(?:private|confidential|secret)\b/i.exec(object);
      if (!modifier) continue;
      // A recipient prefix does not change the access modifier in “a private method”.
      if (/^private (?:methods?|functions?|fields?|class(?:es)?|constructors?)(?: (?:named|called) \w+)?$/i.test(object.slice(modifier.index))) continue;
      return true;
    }
    // Preserve line and sentence boundaries for standalone draft labels.
    context.restricted ||= normalized.split(/[.!?,;:|\r\n\u2028\u2029\p{Ps}\p{Pe}“”"–—]/u).some(part =>
      /^(?:(?:\w+ly|very|top) )*(?:private|confidential|secret)(?: (?:and|&) (?:private|confidential|secret))?$/i.test(plain(part)));
    // A declaration depends on the predicate, not the subject or a drafting verb.
    if (/(?:\b(?:is|are|was|were|stays?|remains?|marked|classified|designated)|['’](?:s|re)) (?:as )?(?:\w+ly )*(?:private|confidential|secret)\b/i.test(text)) return true;
    // The object of a confidentiality instruction is unrestricted. Scan each
    // clause once, without a noun list, distance limit or repeated wildcard search.
    for (const clause of text.split(/[!?;]|\.(?= |$)/)) {
      const directive = /\b(?:keep|leave|hold|treat|handle|mark|classify|consider|make|remain|stay|must be|should be)\b/i.exec(clause);
      if (directive && /\b(?:private|confidential|secret)\b/i.test(clause.slice(directive.index))) return true;
    }
  }
  // The second signal may be an ordinary draft with no privacy words at all.
  return (context.restricted && context.drafting) ||
    /\b(?:private|confidential|unsent) (?:group |direct )?(?:draft|message|note|handoff|mail|email|reply|letter|memo)s?\b/i.test(text) ||
    /\bprivately (?:draft|write|send|message|tell|share)\b|\b(?:send|share|deliver) (?:it |this )?privately\b/i.test(text) ||
    /\b(?:do not|don['’]t|never) (?:share|disclose|forward|reveal|divulge|redistribute)\b/i.test(text) ||
    /\b(?:draft|message|note|handoff) (?:as )?(?:private|confidential)\b/i.test(text);
};
// Markers and private actions apply to every reader. Only agent history opts into prose.
const privateText = (raw: string, context?: ReturnType<typeof draftContext>): boolean => {
  const marked = (text: string) => privateAction.test(text) || sessionMarker.test(text) || promptMarker.test(text.trim()) ||
    (context !== undefined && privateProse(text, context));
  const clean = raw.replace(harnessNotes, "");
  return marked(raw) || (raw !== clean && marked(clean));
};

/** Builds turns as live capture keeps them: a person message opens one, and answer text after it joins it. */
/** A "why" event is readable reasoning only; signed or encrypted reasoning never becomes one. A tool event's text is its result. */
export type HistoryEvent = { who: "person" | "agent" | "tool" | "why"; text: string; id?: string; name?: string; args?: string; paths?: string[]; at?: string | undefined };
const turnBuilder = (events?: HistoryEvent[], settledOnly = false) => {
  const context = settledOnly ? draftContext() : undefined;
  const restricted = (raw: string) => privateText(raw, context);
  const turns: PastTurn[] = [];
  const calls = new Map<string, HistoryEvent>();
  let open: { at: string; user: string; answers: string[] } | undefined;
  let marked = false;
  let end: string | undefined;
  const close = (): void => {
    if (!open) return;
    const assistant = open.answers.join("\n").trim();
    if (settledOnly && restricted(assistant)) marked = true;
    turns.push({ at: open.at, user: open.user, assistant });
    open = undefined;
  };
  return {
    restricted,
    person: (at: string | undefined, raw: string, parts?: unknown): void => {
      const text = raw.replace(harnessNotes, "").trim();
      if (at !== undefined && text) close();
      // A marker at the edge of one text part can disappear inside a joined prompt.
      if (Array.isArray(parts) && parts.some(part => isLoose(part) && typeof part.text === "string" && privateText(part.text))) marked = true;
      if (restricted(raw)) marked = true;
      if (at === undefined || text.length === 0) return;
      events?.push({ who: "person", text, at });
      end = at;
      open = { at, user: text, answers: [] };
    },
    answer: (text: string, at?: string): void => {
      if (open === undefined || !text.trim()) return;
      if (privateAction.test(text)) marked = true;
      open.answers.push(text.trim());
      end = at ?? end;
      events?.push({ who: "agent", text, at });
    },
    tool: (part: Loose, at?: string): void => {
      const state = isLoose(part.state) ? part.state : part;
      const name = String(part.name ?? part.tool ?? part.toolName ?? "tool");
      const input = state.input ?? state.arguments ?? state.args ?? {};
      // Inspect the call before filtering events. Never classify a tool by unrelated result text.
      if (privateAction.test(name)) { marked = true; return; }
      const serialized = JSON.stringify(input);
      if (privateAction.test(serialized) || (settledOnly && restricted(typeof input === "string" ? input : serialized))) { marked = true; return; }
      if (!events || !open || part.synthetic || part.ignored) return;
      const fields = isLoose(input) ? input : typeof input === "string" ? parsed(input) : undefined;
      // Redact before JSON escaping obscures quoted secrets in commands and patches.
      const args = typeof input === "string" && !fields ? redactSecrets(input) : JSON.stringify(fields ?? input, (key, value) => {
        if (/(?:token|secret|password|passwd|api[_-]?key|private[_-]?key|access[_-]?key|authorization|cookie|^pass)$/i.test(key)) return "[secret]";
        return typeof value === "string" ? redactSecrets(value) : value;
      });
      const paths = /edit|write|patch/i.test(name) ? [fields?.filePath, fields?.file_path, fields?.path].filter((p): p is string => typeof p === "string") : [];
      const patch = /patch/i.test(name) ? String(fields?.patchText ?? fields?.patch ?? (typeof input === "string" ? input : "")) : "";
      for (const match of patch.matchAll(/^\*\*\* (?:Add File|Update File|Delete File|Move to): (.+)$/gm)) paths.push(match[1]!);
      const id = [part.call_id, part.callID, part.id].find((value): value is string => typeof value === "string");
      const event: HistoryEvent = { who: "tool", name, args, paths, text: typeof state.output === "string" ? state.output : "", at, ...(id ? { id } : {}) };
      if (id) calls.set(id, event);
      events.push(event);
    },
    why: (text: string, at?: string): void => { if (events && open && text.trim()) events.push({ who: "why", text: text.trim(), at }); },
    result: (id: unknown, text: string): void => { const call = typeof id === "string" ? calls.get(id) : undefined; if (call) call.text = text; },
    done: () => { close(); return { turns, marked, end }; },
  };
};

async function* linesOf(path: string, stable = false) {
  const file = stable ? await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK) : undefined;
  try {
    const before = await file?.stat({ bigint: true });
    if (before && (!before.isFile() || before.nlink !== 1n)) throw new Error("Invalid transcript");
    const raw = file ? file.createReadStream({ autoClose: false }) : createReadStream(path);
    const input = path.endsWith(".zst") ? raw.pipe(createZstdDecompress()) : raw;
    if (input !== raw) raw.on("error", (error) => input.destroy(error));
    try {
      if (!before) { yield* createInterface({ input, crlfDelay: Infinity }); return; }
      // Readline accepts a partial final line and replaces invalid UTF-8. Neither
      // is evidence of a committed record, including in a compressed rollout.
      const decoder = new TextDecoder("utf-8", { fatal: true });
      let tail = "";
      for await (const chunk of input) {
        const lines = (tail + decoder.decode(chunk, { stream: true })).split("\n");
        tail = lines.pop()!;
        yield* lines;
      }
      if (tail || decoder.decode()) throw new Error("Partial transcript");
      const after = lstatSync(path, { bigint: true });
      if (before.dev !== after.dev || before.ino !== after.ino || before.size !== after.size || before.ctimeNs !== after.ctimeNs ||
        before.size !== BigInt(raw.bytesRead)) throw new Error("Transcript changed during read");
    } finally { input.destroy(); raw.destroy(); }
  } finally { await file?.close(); }
}
type AcceptSession = (id: string, folder: string) => boolean;
const parsed = (line: string): Loose | undefined => { try { const value: unknown = JSON.parse(line); return isLoose(value) ? value : undefined; } catch { return undefined; } };

/** A Claude Code transcript. Side chains, meta rows and its own notices are left out; tools and thinking only join events. */
export const readClaudeSession = async (path: string, events?: HistoryEvent[], accept?: AcceptSession, settledOnly = false): Promise<PastSession> => {
  const build = turnBuilder(events, settledOnly);
  let pending = false;
  const tools = new Set<string>();
  const seen = new Set<string>();
  const messages = new Set<string>();
  let parent: string | null = null, lastAnswer: string | undefined;
  let sessionId: string | undefined, folder: string | undefined, moved = false;
  for await (const line of linesOf(path, settledOnly)) {
    const row = parsed(line);
    const message = row !== undefined && isLoose(row.message) ? row.message : undefined;
    if (settledOnly) {
      if (!row || typeof row.type !== "string" || row.isApiErrorMessage || row.isSynthetic || row.isSidechain || row.isSubagent ||
        row.agentId != null || row.parentSessionId != null || row.error != null || row.isCompactSummary || row.isMeta ||
        (sessionId && row.sessionId != null && row.sessionId !== sessionId) || (folder && row.cwd != null && row.cwd !== folder)) throw new Error("Invalid Claude record");
      // Unlinked status records never close a prompt. A resume can point to
      // the previous answer instead of its trailing turn-duration record.
      if (row.type !== "user" && row.type !== "assistant" && !message) {
        if (row.type === "error" || row.type === "interrupted" || row.subtype === "api_error" || row.subtype === "interrupted") throw new Error("Failed Claude turn");
        if (row.uuid == null && row.parentUuid == null && ["mode", "api-request-route", "queue-operation", "atis-latch",
          "api-request-shape", "api-request-blob", "api-request", "last-prompt", "cost-state", "file-history-snapshot", "custom-title"].includes(row.type)) continue;
      }
      const resumed: boolean = row.type === "user" && !pending && lastAnswer !== undefined && row.parentUuid === lastAnswer;
      if (typeof row.uuid !== "string" || !row.uuid || messages.has(row.uuid) || (row.parentUuid !== parent && !resumed)) throw new Error("Broken Claude chain");
      messages.add(row.uuid);
      parent = row.uuid;
      if (!message && ((row.type === "attachment" && isLoose(row.attachment) &&
        ["environment", "model", "session_context", "date", "prompt_snapshot"].includes(String(row.attachment.type))) ||
        (row.type === "system" && row.subtype === "turn_duration"))) continue;
      if (row.type !== "user" && row.type !== "assistant") throw new Error("Unknown Claude message");
      if (!message || message.role !== row.type || !isoOf(row.timestamp) || typeof row.sessionId !== "string" || !row.sessionId ||
        typeof row.cwd !== "string" || !row.cwd || (row.origin != null && (!isLoose(row.origin) || row.origin.kind !== "human")) ||
        message.error != null || message.model === "<synthetic>") throw new Error("Invalid Claude message");
      if (Array.isArray(message.content)) {
        if (!message.content.length || message.content.some(part => !isLoose(part) || (part.type === "text"
          ? typeof part.text !== "string" || part.thought || (row.type === "user" && privateText(part.text, draftContext()))
          : row.type === "user" ? part.type !== "tool_result" : !(part.type === "tool_use" ||
            (part.type === "thinking" && typeof part.thinking === "string") || (part.type === "redacted_thinking" && typeof part.data === "string"))))) throw new Error("Invalid Claude content");
      } else if (row.type !== "user" || typeof message.content !== "string") throw new Error("Invalid Claude content");
    }
    if (row === undefined || message === undefined || row.isSidechain === true) continue;
    if (typeof row.sessionId === "string" && sessionId !== undefined && sessionId !== row.sessionId) throw new Error("Mixed session identifiers");
    sessionId ??= typeof row.sessionId === "string" ? row.sessionId : undefined;
    if (typeof row.cwd === "string" && row.cwd !== folder) {
      if (accept && (!sessionId || !accept(sessionId, row.cwd))) throw new Error("Unrelated session");
      folder ??= row.cwd;
      if (folder !== row.cwd) moved = true;
    }
    if (row.type === "user" && message.role === "user") {
      const said = message.content;
      const toolResult = Array.isArray(said) && said.some((part) => isLoose(part) && part.type === "tool_result");
      const byPerson = !isLoose(row.origin) || row.origin.kind === "human";
      if (settledOnly) {
        if (toolResult && Array.isArray(said)) {
          for (const part of said) if (!pending || !isLoose(part) || part.type !== "tool_result" ||
            part.is_error || (typeof part.content !== "string" && !Array.isArray(part.content)) ||
            typeof part.tool_use_id !== "string" || !tools.delete(part.tool_use_id)) throw new Error("Unmatched Claude tool result");
        } else {
          const text = textIn(said, ["text"]).replace(harnessNotes, "").trim();
          if (pending || !text || row.sourceToolAssistantUUID != null || row.toolUseResult != null || /^\[Request interrupted by user/i.test(text)) throw new Error("Unanswered Claude prompt");
          pending = true;
        }
      }
      if (byPerson && row.isMeta !== true && row.isCompactSummary !== true) build.person(toolResult ? undefined : isoOf(row.timestamp), textIn(said, ["text"]), said);
      if (toolResult && events) for (const part of said) if (isLoose(part) && part.type === "tool_result") build.result(part.tool_use_id, textIn(part.content, ["text"]));
    } else if (row.type === "assistant" && row.isApiErrorMessage !== true && message.model !== "<synthetic>") {
      if (settledOnly) {
        if (!pending) throw new Error("Unpaired Claude answer");
        if (Array.isArray(message.content)) for (const part of message.content) if (isLoose(part) && part.type === "tool_use") {
          if (typeof part.id !== "string" || !part.id || seen.has(part.id) || typeof part.name !== "string" || !part.name || !isLoose(part.input)) throw new Error("Invalid Claude tool");
          seen.add(part.id);
          tools.add(part.id);
        }
        if (message.stop_reason === "end_turn" && !tools.size && textIn(message.content, ["text"]).trim()) {
          pending = false;
          lastAnswer = parent ?? undefined;
        }
        else if (message.stop_reason != null && !(message.stop_reason === "tool_use" && tools.size)) throw new Error("Incomplete Claude answer");
      }
      // Only the readable thinking text; its signature and redacted_thinking blocks are never read.
      if (Array.isArray(message.content)) for (const part of message.content) if (isLoose(part) && part.type === "thinking" && typeof part.thinking === "string") build.why(part.thinking, isoOf(row.timestamp));
      build.answer(textIn(message.content, ["text"]), isoOf(row.timestamp));
      if (Array.isArray(message.content)) for (const part of message.content) if (isLoose(part) && part.type === "tool_use") build.tool(part, isoOf(row.timestamp));
    }
  }
  if (pending || tools.size) throw new Error("Pending Claude turn");
  return { sessionId, folder, moved, helper: false, ...build.done() };
};

/** A Codex rollout, plain or compressed. Its own instruction and context messages are left out; tools and reasoning only join events. */
export const readCodexSession = async (path: string, events?: HistoryEvent[], accept?: AcceptSession, settledOnly = false): Promise<PastSession> => {
  const build = turnBuilder(events, settledOnly);
  let task: string | undefined, pending = false, answer = "", promptAt = 0, answerAt = 0;
  const tasks = new Set<string>();
  const tools = new Map<string, string>();
  const mcp = new Set<string>();
  const seen = new Set<string>();
  let sessionId: string | undefined, folder: string | undefined, helper = false, moved = false;
  for await (const line of linesOf(path, settledOnly)) {
    if (!events && !settledOnly && !line.includes("\"session_meta\"") && !line.includes("\"message\"") && !line.includes("\"turn_context\"") && !line.includes("_call\"") && !line.includes("mcp_tool_call_")) continue;
    const row = parsed(line);
    const payload = row !== undefined && isLoose(row.payload) ? row.payload : undefined;
    if (settledOnly && (!row || !payload || !isoOf(row.timestamp))) throw new Error("Incomplete Codex record");
    if (row === undefined || payload === undefined) continue;
    if (!settledOnly && (payload.type === "mcp_tool_call_end" || payload.type === "mcp_tool_call_begin")) {
      if (privateAction.test(JSON.stringify(payload.invocation ?? {}))) return { sessionId, folder, helper, marked: true, turns: [] };
    }
    if (settledOnly) {
      if (row.type === "session_meta") {
        if (task || pending || (sessionId && !tasks.size) || payload.turn_id != null || typeof payload.id !== "string" || !payload.id ||
          typeof payload.cwd !== "string" || !payload.cwd || ("thread_id" in payload && payload.thread_id !== payload.id) ||
          ("session_id" in payload && payload.session_id !== payload.id) ||
          payload.forked_from_id != null || payload.subagent != null || payload.parent_thread_id != null || payload.parent_id != null ||
          payload.agent_role != null || payload.agent_nickname != null || !["cli", "vscode", "exec", "appServer", "app_server"].includes(String(payload.source))) throw new Error("Invalid Codex session");
      } else if (!sessionId || ("cwd" in payload && payload.cwd !== folder) || ("session_id" in payload && payload.session_id !== sessionId) ||
        ("thread_id" in payload && payload.thread_id !== sessionId) || ("turn_id" in payload && payload.turn_id !== task &&
          !(row.type === "event_msg" && payload.type === "task_started"))) throw new Error("Mixed Codex session");
      if (payload.error != null || payload.incomplete_details != null || (payload.status != null && payload.status !== "completed")) throw new Error("Failed Codex record");
      if (row.type === "world_state" || row.type === "token_usage_record") {
        if (!task) throw new Error("Orphaned Codex metadata");
        continue;
      }
      if (row.type === "turn_context" && payload.cwd !== folder) throw new Error("Invalid Codex folder");
      if (row.type === "response_item" && payload.type !== "message") {
        if (!pending || answer) throw new Error("Orphaned Codex response");
        const id = payload.call_id;
        if (payload.type === "function_call" || payload.type === "custom_tool_call") {
          if (typeof id !== "string" || !id || seen.has(id) || typeof payload.name !== "string" || !payload.name ||
            (payload.type === "function_call" ? typeof payload.arguments !== "string" || !parsed(payload.arguments) : typeof payload.input !== "string") ||
            privateAction.test(String(payload.namespace ?? ""))) throw new Error("Invalid Codex tool");
          seen.add(id);
          tools.set(id, `${payload.type}_output`);
        } else if (payload.type === "function_call_output" || payload.type === "custom_tool_call_output") {
          if (typeof id !== "string" || tools.get(id) !== payload.type || payload.output == null) throw new Error("Invalid Codex result");
          tools.delete(id);
        } else if (!["reasoning", "web_search_call", "image_generation_call"].includes(String(payload.type))) throw new Error("Unknown Codex response");
      } else if (!["session_meta", "turn_context", "response_item", "event_msg"].includes(String(row.type))) throw new Error("Unknown Codex record");
    }
    if (settledOnly && row.type === "event_msg") {
      if (payload.type === "task_started") {
        if (task || pending || (!tasks.size && promptAt) || typeof payload.turn_id !== "string" || !payload.turn_id || tasks.has(payload.turn_id)) throw new Error("Invalid Codex task");
        task = payload.turn_id;
        tasks.add(task);
      } else if (payload.type === "task_complete") {
        if (!task || task !== payload.turn_id || !pending || !answer || tools.size || Date.parse(isoOf(row.timestamp)!) < answerAt || ("last_agent_message" in payload &&
          (typeof payload.last_agent_message !== "string" || payload.last_agent_message.trim() !== answer))) throw new Error("Incomplete Codex task");
        task = undefined; pending = false; answer = "";
      } else if (payload.type === "user_message") {
        if (!task || answer || typeof payload.message !== "string" || build.restricted(payload.message)) throw new Error("Invalid Codex prompt event");
      } else if (payload.type === "item_completed") {
        const item = payload.item;
        if (!task || payload.turn_id !== task || payload.thread_id !== sessionId || !isLoose(item) ||
          (item.type !== "UserMessage" && item.type !== "AgentMessage")) throw new Error("Invalid Codex item");
        if (item.type === "UserMessage" && (answer || !Array.isArray(item.content) || item.content.some(part => !isLoose(part) ||
          typeof part.text !== "string" || build.restricted(part.text)))) throw new Error("Invalid Codex prompt mirror");
      } else if (payload.type === "mcp_tool_call_begin" || payload.type === "mcp_tool_call_end") {
        const id = payload.call_id;
        if (!pending || answer || typeof id !== "string" || !id || !isLoose(payload.invocation) ||
          build.restricted(JSON.stringify(payload.invocation)) || (isLoose(payload.result) &&
          (payload.result.Err != null || (isLoose(payload.result.Ok) && payload.result.Ok.isError)))) throw new Error("Invalid Codex MCP event");
        if (payload.type === "mcp_tool_call_begin" && !mcp.has(id)) mcp.add(id);
        else if (payload.type !== "mcp_tool_call_end" || !mcp.delete(id)) throw new Error("Unmatched Codex MCP event");
      } else if (!["thread_settings_applied", "agent_message", "token_count", "agent_reasoning", "agent_reasoning_raw_content",
        "exec_command_begin", "exec_command_end", "patch_apply_begin", "patch_apply_end", "turn_diff", "plan_update",
        "web_search_begin", "web_search_end"].includes(String(payload.type))) throw new Error("Failed or unknown Codex event");
    }
    if (row.type === "session_meta" || row.type === "turn_context") {
      if (row.type === "session_meta") {
        if (typeof payload.id === "string" && sessionId !== undefined && sessionId !== payload.id) throw new Error("Mixed session identifiers");
        sessionId ??= typeof payload.id === "string" ? payload.id : undefined;
        helper ||= isLoose(payload.source) && payload.source.subagent !== undefined;
      }
      if (typeof payload.cwd === "string" && payload.cwd !== folder) {
        if (accept && (!sessionId || !accept(sessionId, payload.cwd))) throw new Error("Unrelated session");
        folder ??= payload.cwd;
        if (folder !== payload.cwd) moved = true;
      }
    } else if (row.type === "response_item" && payload.type === "message") {
      if (settledOnly) {
        if (payload.role === "developer" || payload.role === "system") continue;
        const user = payload.role === "user";
        if ((!user && payload.role !== "assistant") || !Array.isArray(payload.content) || !payload.content.length ||
          payload.content.some(part => !isLoose(part) || part.type !== (user ? "input_text" : "output_text") ||
            typeof part.text !== "string" || (user && privateText(part.text, draftContext())))) throw new Error("Invalid Codex message");
      }
      if (payload.role === "user") {
        const text = textIn(payload.content, ["input_text"]);
        if (settledOnly && (!text.trim() || privateText(text, draftContext()))) throw new Error("Invalid Codex prompt");
        if (settledOnly && !text.replace(harnessNotes, "").trim()) continue;
        if (codexInstructions.test(text.trim())) continue;
        if (settledOnly && (pending || (tasks.size && !task))) throw new Error("Unanswered Codex prompt");
        if (settledOnly) { pending = true; promptAt = Date.parse(isoOf(row.timestamp)!); }
        build.person(isoOf(row.timestamp), text, payload.content);
      } else if (payload.role === "assistant") {
        const text = textIn(payload.content, ["output_text"]);
        if (settledOnly) {
          answerAt = Date.parse(isoOf(row.timestamp)!);
          if (!pending || answer || !text.trim() || answerAt < promptAt) throw new Error("Orphaned Codex answer");
        }
        if (settledOnly && payload.phase !== "commentary") {
          if (tools.size || mcp.size || (payload.phase != null && payload.phase !== "final_answer")) throw new Error("Invalid Codex answer");
          if (task) answer = text.trim();
          else if (payload.status === "completed" || payload.phase === "final_answer") pending = false;
          else throw new Error("Unsettled Codex answer");
        }
        build.answer(text, isoOf(row.timestamp));
      }
    } else if (row.type === "response_item" && (payload.type === "function_call" || payload.type === "custom_tool_call")) build.tool(payload, isoOf(row.timestamp));
    else if (row.type === "response_item" && (payload.type === "function_call_output" || payload.type === "custom_tool_call_output")) build.result(payload.call_id, typeof payload.output === "string" ? payload.output : JSON.stringify(payload.output ?? ""));
    // Summaries and plain reasoning text only; encrypted_content is never read.
    else if (row.type === "response_item" && payload.type === "reasoning") build.why([textIn(payload.summary, ["summary_text"]), textIn(payload.content, ["reasoning_text"])].filter(Boolean).join("\n"), isoOf(row.timestamp));
  }
  if (task || pending || tools.size || mcp.size) throw new Error("Pending Codex turn");
  return { sessionId, folder, moved, helper, ...build.done() };
};

/** OpenCode keeps sessions in one SQLite file in two layouts. */
const openOpenCode = openForeignReadOnly;
const tablesIn = (database: DatabaseSync): Set<string> => new Set((database.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as { name: string }[]).map((row) => row.name));

/** Every top level OpenCode session, as table and id. Child sessions are another agent's helpers. */
export const listOpenCodeSessions = (path: string): { readonly table: "session" | "session_v2"; readonly id: string; readonly folder: string | undefined; readonly updated: number }[] => {
  if (!existsSync(path)) return [];
  const database = openOpenCode(path);
  try {
    const tables = tablesIn(database);
    // A migrated id belongs to v2, even when its old copy was a root in another project.
    const legacy = tables.has("session_v2") ? " AND NOT EXISTS (SELECT 1 FROM session_v2 WHERE session_v2.id = session.id)" : "";
    return (["session", "session_v2"] as const).filter((table) => tables.has(table)).flatMap((table) =>
      // SAFETY: the named columns of OpenCode's session tables.
      (database.prepare(`SELECT id, directory, coalesce(time_updated, time_created) AS updated FROM ${table} WHERE parent_id IS NULL${table === "session" ? legacy : ""}`).all() as { id: string; directory: string | null; updated: number }[])
        .map((row) => ({ table, id: row.id, folder: row.directory ?? undefined, updated: Number(row.updated) })));
  } finally { database.close(); }
};

/** Check just this session, not the database mtime: other conversations can be live. */
export const openCodeRevision = (path: string, table: "session" | "session_v2", id: string, folder: string | undefined): number | undefined => {
  const database = openOpenCode(path);
  try {
    const row = database.prepare(`SELECT coalesce(time_updated, time_created) AS updated FROM ${table} WHERE id = ? AND parent_id IS NULL AND directory IS ?`).get(id, folder ?? null);
    return row && Number(row.updated);
  } finally { database.close(); }
};

// Exclude the whole conversation, even on summary reads where tool arguments are never selected.
export function privateOpenCodeMail(db: DatabaseSync, table: string, id: string): boolean {
  const sources = table === "session" ? ["part"] : tablesIn(db).has("session_part") ? ["session_message", "session_part"] : ["session_message"];
  return sources.some(source => !!db.prepare(`SELECT 1 FROM ${source} WHERE session_id=? AND
    (instr(data,'offline_send') OR instr(data,'offline_inbox') OR instr(data,'offline_revoke') OR
     instr(data,'handoff_private') OR instr(data,'handoff_group') OR instr(data,'project_inbox')) LIMIT 1`).get(id));
}

// A v2 step can stop before its execution fails. On marker-aware schemas require
// the subsequent successful idle too. Read the same parts we check, including tools.
function settledV2(db: DatabaseSync, id: string, tables: Set<string>, build: ReturnType<typeof turnBuilder>): boolean {
  const columns = new Set(db.prepare("PRAGMA table_info(session_v2)").all().map(row => row.name));
  const idle = columns.has("time_idle") || columns.has("idle_outcome") || columns.has("outcome");
  const guards = ["time_suspended", "time_compacting", "revert", "fork_session_id", "fork_boundary", "workspace_id"].filter(key => columns.has(key)).map(key => `${key} IS NULL`);
  if (columns.has("time_idle")) guards.push("typeof(time_idle) = 'integer' AND time_idle > 0");
  if (columns.has("time_busy")) guards.push("(time_busy IS NULL OR (typeof(time_busy) = 'integer' AND time_busy <= time_idle))");
  if (columns.has("idle_outcome")) guards.push("idle_outcome = 'succeeded'");
  if (columns.has("outcome")) guards.push("outcome = 'succeeded'");
  if (guards.length && !db.prepare(`SELECT 1 FROM session_v2 WHERE id = ? AND ${guards.join(" AND ")}`).get(id)) return false;
  // 2.5.1 dropped session_pending; earlier databases can have both queues.
  for (const queue of ["session_pending", "session_inbox"]) {
    if (tables.has(queue) && db.prepare(`SELECT 1 FROM ${queue} WHERE session_id = ?`).get(id)) return false;
  }
  if (!idle && tables.has("event")) {
    // Older inline writers persist execution terminals separately when event
    // persistence is enabled. A later success cannot repair a failed execution.
    const lifecycle = db.prepare(`SELECT type FROM event WHERE aggregate_id = ? AND type GLOB 'session.execution.*' ORDER BY seq`).iterate(id);
    let running = false;
    for (const event of lifecycle) {
      if (event.type === "session.execution.started.1" && !running) running = true;
      else if (event.type === "session.execution.succeeded.1" && running) running = false;
      else return false;
    }
    if (running) return false;
  }
  // Storage can change between messages. A split assistant has an empty inline
  // array. Use the ordered split rows for that message only, never both copies.
  const split = tables.has("session_part") ? db.prepare(`SELECT session_id, ordinal, type, call_id, data
    FROM session_part WHERE message_id = ? ORDER BY ordinal`) : undefined;
  let pending = false, awaitingIdle = false, markers = idle;
  for (const row of db.prepare(`SELECT m.id, m.seq, m.time_created, m.type, json_type(m.data) AS shape, json_extract(m.data, '$.finish') AS finish,
      json_extract(m.data, '$.status') AS status, json_extract(m.data, '$.time.completed') AS completed,
      json_extract(m.data, '$.outcome') AS outcome, CASE WHEN json_type(m.data, '$.text') = 'text'
        AND NOT coalesce(json_extract(m.data, '$.synthetic'), 0) AND NOT coalesce(json_extract(m.data, '$.ignored'), 0)
        THEN json_extract(m.data, '$.text') END AS prompt,
      CASE WHEN m.type = 'user' AND json_extract(m.data, '$.text') = '' AND json_type(m.data, '$.files') = 'array'
        THEN EXISTS (SELECT 1 FROM json_each(m.data, '$.files') f WHERE f.type = 'object'
          AND json_extract(f.value, '$.source.type') = 'inline' AND json_extract(f.value, '$.mime') IN ('image/png','image/jpeg','image/webp')
          AND json_type(f.value, '$.data') = 'text' AND length(json_extract(f.value, '$.data')) > 0) END AS imageOnly,
      json_extract(m.data, '$.error') IS NOT NULL OR json_extract(m.data, '$.retry') IS NOT NULL AS failed,
      CASE WHEN m.type = 'assistant' AND json_type(m.data, '$.content') = 'array' THEN json_extract(m.data, '$.content') END AS parts
    FROM session_message m WHERE m.session_id = ? ORDER BY m.seq`).iterate(id)) {
    const at = isoOf(row.time_created);
    if (!at || typeof row.id !== "string" || !row.id || !Number.isSafeInteger(row.time_created) || !Number.isSafeInteger(row.seq) || row.shape !== "object" || row.failed) return false;
    if (row.type === "user") {
      if (pending || (markers && awaitingIdle) || typeof row.prompt !== "string") return false;
      // Preserve the turn boundary without returning attachment bytes or filenames.
      const prompt = row.imageOnly === 1 ? "[Image attached]" : row.prompt;
      if (!prompt.replace(harnessNotes, "").trim()) return false;
      build.person(at, prompt);
      pending = true;
    } else if (row.type === "assistant") {
      if (!pending || !Number.isSafeInteger(row.completed) || Number(row.completed) <= 0) return false;
      const separate = split?.all(row.id);
      const parts: unknown = separate?.length ? separate.map((p, ordinal) => {
        const part = typeof p.data === "string" ? parsed(p.data) : undefined;
        if (!part || p.session_id !== id || p.type !== part.type || p.ordinal !== ordinal ||
          p.call_id !== (part.type === "tool" ? part.id : null)) return undefined;
        return part;
      }) : typeof row.parts === "string" ? JSON.parse(row.parts) : undefined;
      if (!Array.isArray(parts)) return false;
      let answer = false, tool = false, localTool = false;
      for (const part of parts) {
        if (!isLoose(part)) return false;
        if (part.type === "reasoning" && typeof part.text === "string") {
          if (part.time != null && (!isLoose(part.time) || !Number.isSafeInteger(part.time.completed))) return false;
          continue;
        }
        if (part.type === "text" && typeof part.text === "string") {
          if (part.ignored || part.synthetic) continue;
          answer ||= Boolean(part.text.trim());
          build.answer(part.text, at);
        } else if (part.type === "tool" && typeof part.name === "string" && part.name && isLoose(part.state)) {
          const { input, status, error, metadata, content } = part.state;
          if (status !== "completed" || error != null || !isLoose(input) || typeof part.id !== "string" || !part.id ||
            !isLoose(part.time) || !Number.isSafeInteger(part.time.completed) || Number(part.time.completed) <= 0 ||
            !Array.isArray(content) || !content.length || (metadata != null && !isLoose(metadata))) return false;
          // Code Mode records the actual subcalls even for computed tool names.
          const calls = isLoose(metadata) ? metadata.toolCalls : undefined;
          if (part.name === "execute" || calls != null) {
            if (!Array.isArray(calls) || (isLoose(metadata) && metadata.error) || calls.some(call => !isLoose(call) ||
              call.status !== "completed" || typeof call.tool !== "string" || !call.tool || privateAction.test(call.tool) ||
              build.restricted(JSON.stringify(call.input ?? {})))) return false;
          }
          build.tool({ id: part.id, name: part.name, input }, at);
          tool = true;
          localTool ||= part.executed !== true;
        } else return false;
      }
      // A provider-executed tool can finish alongside the answer. Local calls
      // require a subsequent model step, even if they returned successfully.
      if (row.finish === "stop" && answer && !localTool) { pending = false; awaitingIdle = true; }
      else if (row.finish !== "tool-calls" || !tool) return false;
    } else if (row.type === "idle") {
      if (pending || row.outcome !== "succeeded") return false;
      markers = true;
      awaitingIdle = false;
    } else if (row.type === "compaction" ? row.status !== "completed" : row.type === "shell" ? row.status !== "exited"
      : !["agent-switched", "model-switched", "system", "synthetic", "skill"].includes(String(row.type))) return false;
  }
  return !pending && !(markers && awaitingIdle);
}

export const readOpenCodeSession = (path: string, table: "session" | "session_v2", id: string, folder: string | undefined, events?: HistoryEvent[], settledOnly = false): PastSession => {
  const build = turnBuilder(events, settledOnly);
  const database = openOpenCode(path);
  try {
    // Keep layout selection, scope, completion and returned parts in one read snapshot.
    database.exec("BEGIN");
    const session = database.prepare(`SELECT directory FROM ${table} WHERE id = ? AND parent_id IS NULL`).get(id);
    if (!session || (session.directory ?? undefined) !== folder) return { sessionId: id, folder: undefined, helper: true, marked: false, turns: [] };
    if (privateOpenCodeMail(database, table, id)) return { sessionId: id, folder, helper: false, marked: true, turns: [] };
    if (settledOnly) {
      const tables = tablesIn(database);
      if (table === "session_v2") {
        if (!settledV2(database, id, tables, build)) throw new Error("Unsettled OpenCode session");
        return { sessionId: id, folder, helper: false, ...build.done() };
      }
      if (tables.has("session_v2") && database.prepare("SELECT 1 FROM session_v2 WHERE id = ?").get(id)) throw new Error("Superseded OpenCode session");
    }
    // SAFETY: text only, by message and role, in order. Reasoning text and tool parts are read only when events are asked for;
    // file and synthetic parts never leave SQLite.
    // Recheck the listed root and directory in the same snapshot as its messages.
    // A moved v2 transcript can span projects. Never attribute it all to the last location.
    // A v1 prompt is stored before the model chooses a tool. For agent history, require
    // a final answer to each prompt in this same snapshot, not a tool step or partial stream.
    const rows = (table === "session"
      ? database.prepare(`SELECT m.id AS message, m.time_created AS at, json_extract(m.data, '$.role') AS role,
          json_extract(p.data, '$.type') AS type,
          CASE json_extract(p.data, '$.type') WHEN 'tool' THEN p.data ELSE json_extract(p.data, '$.text') END AS text
        FROM session s JOIN message m ON m.session_id = s.id JOIN part p ON p.message_id = m.id AND p.session_id = m.session_id
        WHERE s.id = ? AND s.directory IS ? AND s.parent_id IS NULL
          AND (? = 0 OR NOT EXISTS (
            SELECT id FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'user'
            EXCEPT
            SELECT json_extract(data, '$.parentID') FROM message WHERE session_id = ? AND json_extract(data, '$.role') = 'assistant'
              AND json_extract(data, '$.finish') = 'stop' AND json_extract(data, '$.time.completed') > 0 AND json_extract(data, '$.error') IS NULL
          ))
          AND coalesce(json_extract(p.data, '$.synthetic'), 0) = 0 AND coalesce(json_extract(p.data, '$.ignored'), 0) = 0
          AND (json_extract(p.data, '$.type') = 'text' OR (? AND json_extract(p.data, '$.type') IN ('reasoning', 'tool')))
        ORDER BY m.time_created, m.id, p.id`).all(id, folder ?? null, settledOnly ? 1 : 0, id, id, events ? 1 : 0)
      : database.prepare(`SELECT m.id AS message, m.time_created AS at, m.type AS role,
          CASE m.type WHEN 'user' THEN 'text' ELSE json_extract(item.value, '$.type') END AS type,
          CASE WHEN m.type = 'user' THEN json_extract(m.data, '$.text')
               WHEN json_extract(item.value, '$.type') IN ('tool', 'tool-call', 'tool_use') THEN item.value
               ELSE json_extract(item.value, '$.text') END AS text
        FROM session_v2 s JOIN session_message m ON m.session_id = s.id
        LEFT JOIN json_each(m.data, '$.content') item ON m.type = 'assistant'
        WHERE s.id = ? AND s.directory IS ? AND s.parent_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM session_message moved WHERE moved.session_id = s.id AND moved.type = 'location-switched')
          AND (m.type = 'user' OR (m.type = 'assistant' AND item.type = 'object' AND
            (json_extract(item.value, '$.type') = 'text' OR (? AND json_extract(item.value, '$.type') IN ('tool', 'tool-call', 'tool_use')))))
        ORDER BY m.seq, item.key`).all(id, folder ?? null, events ? 1 : 0)) as { message: string; at: number; role: string; type: string; text: string | null }[];
    for (let index = 0; index < rows.length;) {
      const first = rows[index]!;
      const at = isoOf(Number(first.at));
      const group: typeof rows = [];
      for (; index < rows.length && rows[index]!.message === first.message; index += 1) group.push(rows[index]!);
      const text = group.filter((row) => row.type === "text").reduce((all, row) => `${all}${all.length === 0 ? "" : "\n"}${row.text ?? ""}`, "");
      if (first.role === "user") build.person(at, text, group);
      else if (first.role === "assistant" && !events) build.answer(text, at);
      // Events keep the parts in the order the model wrote them.
      else if (first.role === "assistant") for (const row of group) {
        if (row.type === "reasoning") build.why(row.text ?? "", at);
        else if (row.type === "tool" || row.type === "tool-call" || row.type === "tool_use") {
          const tool = parsed(row.text ?? "");
          if (tool && row.type === "tool" && table === "session_v2" && isLoose(tool.state)) {
            build.tool({ id: tool.id, name: tool.name, input: tool.state.input, output: textIn(tool.state.content, ["text"]) }, at);
          } else if (tool) build.tool(tool, at);
        }
        else build.answer(row.text ?? "", at);
      }
    }
  } finally { database.close(); }
  return { sessionId: id, folder, helper: false, ...build.done() };
};

/* Dating a notes file. Git's own blame gives each line the time it last changed; lines git does
   not hold yet, and files outside git, take the file's modified time. Only a git found at a fixed
   install place runs, never the system shim that may ask to install tools. */
const gitPlaces = ["/opt/homebrew/bin/git", "/usr/local/bin/git", "/Library/Developer/CommandLineTools/usr/bin/git"];
const gitBinary = (): string | undefined => gitPlaces.find((place) => { try { return statSync(place).isFile(); } catch { return false; } });
const blame = (git: string, file: string): Promise<string | undefined> => new Promise((done) => {
  execFile(git, ["--no-optional-locks", "blame", "--line-porcelain", "--", file], { cwd: dirname(file), timeout: 15_000, maxBuffer: 64 * 1024 * 1024, env: { PATH: "/usr/bin:/bin", HOME: homedir(), GIT_OPTIONAL_LOCKS: "0", GIT_TERMINAL_PROMPT: "0" } }, (error, stdout) => done(error === null ? stdout : undefined));
});

/** A notes file as dated groups of lines, oldest first. Each group is one turn for the observer. */
export const readNotesFile = async (path: string, label: string): Promise<PastTurn[]> => {
  const text = await readFile(path, "utf8");
  const changed = statSync(path).mtime.toISOString();
  const git = gitBinary();
  const blamed = git === undefined ? undefined : await blame(git, path);
  const dated: { at: string; line: string }[] = [];
  if (blamed !== undefined) {
    let at = changed, committed = true;
    for (const line of blamed.split("\n")) {
      if (/^[0-9a-f]{40} /.test(line)) committed = !/^0{40} /.test(line);
      else if (line.startsWith("author-time ")) at = committed ? new Date(Number(line.slice(12)) * 1000).toISOString() : changed;
      else if (line.startsWith("\t")) dated.push({ at: committed ? at : changed, line: line.slice(1) });
    }
  } else for (const line of text.split("\n")) dated.push({ at: changed, line });
  const groups = new Map<string, string[]>();
  for (const { at, line } of dated) if (line.trim().length > 0) groups.set(at, [...groups.get(at) ?? [], line]);
  return [...groups].sort(([left], [right]) => left.localeCompare(right)).map(([at, lines]) => ({ at, user: `The person's ${label} says:\n${lines.join("\n")}`, assistant: "" }));
};
