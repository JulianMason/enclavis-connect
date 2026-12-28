import type { DatabaseSync } from "node:sqlite";
import { roughTokens, sha256 } from "../persistence/memory-store.js";
import { projectKeyOf, registeredMemoryFolder } from "./memory-project.js";

const terms = (text: string): string[] => text.normalize("NFKC").toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const factWords = (text: string) => terms(text.replace(/\b(?:stored|kept|located|placed|lives?) (?:in|at)\b/gi, "in"))
  .filter(word => !/^(?:the|is|are|our|we)$/.test(word));
const orderedKey = (words: string[]) => sha256(`fact:2:${words.join(" ")}`);

/** Keep direction, qualifiers and repeated terms. Never drop an arbitrary word from each side. */
export const factKeys = (text: string, lengths?: Set<number>): string[] => {
  const words = factWords(text);
  if (words.length) lengths?.add(words.length);
  return words.length ? [orderedKey(words)] : [];
};

export const noteHash = (text: string): string => sha256(text.toLowerCase().replace(/\s+/g, " ").trim());
// fact:2 deliberately stays readable for erasure. Its word tokens lose signs,
// comparisons and decimal points, so they cannot prove numeric facts identical.
export const needsExactFact = (text: string): boolean => /[\p{Sm}%]|(?:^|[^\p{L}\p{N}])\p{N}/u.test(text.normalize("NFKC"));
export const digest = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{64}$/.test(value);

// A recall answer can consist solely of identifiers, without the surrounding fact.
// Suppress these echoes, but never erase or merge two notes just for sharing a word.
export function* identifierKeys(text: string) {
  for (const [name] of text.normalize("NFKC").toLowerCase().matchAll(/[\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*/gu)) {
    // Keep legacy part fingerprints as well as a complete hyphenated name.
    const parts = name.split(/[-_]/);
    if (parts.length > 1) parts.push(parts.join(""));
    for (const word of parts) if (word.length >= 8 && /\p{L}/u.test(word) && /\d/.test(word)) yield sha256(`identifier:1:${word}`);
  }
}

// ponytail: a recurring location can survive a rewritten subject and verb. A shared
// landmark prefix can collide, so only suppress evidence, never merge or delete notes by it.
export function* locationKeys(text: string) {
  for (const sentence of text.toLowerCase().split(/[.!?;\n]+/)) {
    const frequency = sentence.match(/\b(always|usually|often|sometimes|rarely|never)\b/)?.[0];
    if (!frequency) continue;
    for (const [, relation, landmark] of sentence.matchAll(/\b(under|underneath|beneath|below|above|over|beside|alongside|behind|inside|outside)\s+(?:(?:the|a|an)\s+)?([a-z]{5,})\b(?=\s*(?:$|[,]))/g)) {
      const direction = /^(under|underneath|beneath|below)$/.test(relation!) ? "below"
        : relation === "over" ? "above" : relation === "alongside" ? "beside" : relation;
      yield sha256(`location:1:${frequency}:${direction}:${landmark!.slice(0, 5)}`);
    }
  }
}

/** Old rows may lack fingerprints. Bad history must never prevent erasure. */
export type FingerprintRow = { text: string; text_hash: string; sources_json: string };
export const fingerprints = (row: FingerprintRow, lengths?: Set<number>): Set<string> => {
  const keys = new Set(factKeys(row.text, lengths));
  if (digest(row.text_hash)) keys.add(row.text_hash);
  let history: unknown;
  try { history = JSON.parse(row.sources_json); } catch { return keys; }
  if (Array.isArray(history)) for (const source of history) {
    if (digest(source?.hash)) keys.add(source.hash);
    if (Array.isArray(source?.keys)) for (const key of source.keys) if (digest(key)) keys.add(key);
    if (Array.isArray(source?.lengths)) for (const n of source.lengths) if (Number.isSafeInteger(n) && n > 0) lengths?.add(n);
  }
  return keys;
};

/** A full erase also invalidates requests that have not yet reached SQLite.
 * Outstanding requests are process-local and cannot survive a restart. */
const erased = new WeakMap<DatabaseSync, number>();
export const eraseGeneration = (database: DatabaseSync): number => erased.get(database) ?? 0;
export const markErased = (database: DatabaseSync): void => { erased.set(database, eraseGeneration(database) + 1); };

export const forgottenEvidence = (database: DatabaseSync, project: string | null, learning = false) => {
  const keys = new Set<string>();
  const lengths = new Set<number>();
  // Old repository tombstones can veto a replay. Old notes never grant access
  // to the contents of other folders that happened to share the repository.
  const folder = project === null ? undefined : registeredMemoryFolder(project);
  const legacy = folder ? projectKeyOf(folder) : null;
  // A general write would reach every project. Check every tombstone before sending
  // unscoped turns to the observer, without hiding another project's own evidence.
  const rows = database.prepare(`SELECT text, text_hash, sources_json FROM memory_items WHERE state = 'forgotten'
    AND json_extract(sources_json, '$[0].resolvedAt') IS NULL AND (project IS NULL OR project = ? OR project = ? OR ?
      OR (project LIKE 'registered:%' AND substr(project, 12 + instr(substr(project, 12), ':')) = ?))`);
  // SAFETY: the three selected memory columns.
  for (const row of rows.iterate(project, legacy, Number(learning && project === null), folder ?? null) as Iterable<FingerprintRow>) {
    for (const key of fingerprints(row, lengths)) keys.add(key);
  }
  if (learning && project === null) {
    // A global observer can otherwise turn a project-only answer into a new
    // general note by changing the words around a copied identifier.
    const scoped = database.prepare("SELECT topic, text, text_hash, sources_json FROM memory_items WHERE state = 'active' AND project IS NOT NULL");
    for (const row of scoped.iterate() as Iterable<FingerprintRow & { topic: string }>) {
      for (const key of fingerprints(row, lengths)) keys.add(key);
      for (const key of identifierKeys(`${row.topic} ${row.text}`)) keys.add(key);
    }
  }
  const matches = (text: string) => keys.has(noteHash(text)) || factKeys(text).some(key => keys.has(key));
  return (text: string, embedded = false) => {
    if (!keys.size || !text) return false;
    for (const key of identifierKeys(text)) if (keys.has(key)) return true;
    for (const key of locationKeys(text)) if (keys.has(key)) return true;
    if (!embedded) return matches(text);
    if (matches(text) || text.split(/\n+|(?<=[.!?;:])\s+/).some(matches)) return true;
    // ponytail: check embedded phrases up to 32 terms; longer notes match whole sentences above.
    const words = factWords(text);
    for (const n of lengths) {
      if (n > 32 || n < 1 || n >= words.length) continue;
      for (let i = 0; i <= words.length - n; i++) if (keys.has(orderedKey(words.slice(i, i + n)))) return true;
    }
    return false;
  };
};

/** Never keep an answer detached from an erased question. Salvage only
 * separate owner statements, and recheck the result for a split phrase. */
export const remainingEvidence = (user: string, assistant: string, blocked: (text: string) => boolean) => {
  const hit = blocked(user);
  if (!hit && !blocked(assistant)) return { user, assistant };
  const sentences = user.split(/(?<=[.!?])\s+|\n+/);
  const kept = sentences.filter(line => !blocked(line));
  if (hit && kept.length === sentences.length) return undefined;
  const independent = kept.filter(line => !/\?|^(?:recall|what|which|who|where|when|why|how|it|that|this (?:one|also)|instead|unless|except|but|and)\b/i.test(line.trim()) && /\S+\s+\S+/.test(line)).join("\n");
  return independent && !blocked(independent) ? { user: independent, assistant: "" } : undefined;
};

/** Remove echoes already waiting for observation in this scope, including
 * unscoped turns that might otherwise promote them to general notes. */
export const scrubQueuedEvidence = (database: DatabaseSync, project: string | null, blocked: (text: string, at: string) => boolean): void => {
  const remove = database.prepare("DELETE FROM memory_turns WHERE id = ?");
  const update = database.prepare("UPDATE memory_turns SET user_text = ?, assistant_text = '', tokens = ? WHERE id = ?");
  const turns = database.prepare("SELECT id, at, user_text, assistant_text FROM memory_turns WHERE project IS NULL OR project = ? OR ? IS NULL").all(project, project);
  for (const row of turns) {
    const kept = remainingEvidence(String(row.user_text), String(row.assistant_text), text => blocked(text, String(row.at)));
    if (!kept) remove.run(row.id);
    else if (kept.user !== row.user_text || kept.assistant !== row.assistant_text) update.run(kept.user, roughTokens(kept.user), row.id);
  }
};

/** Suppress older copies, including a recall answer that contained only the
 * retired label. A later owner statement can deliberately restore a value. */
export const retiredEvidence = (database: DatabaseSync, project: string | null, learning = false) => {
  const until = new Map<string, string>();
  const lengths = new Set<number>();
  const rows = database.prepare(`SELECT i.happened_at, s.value AS source FROM memory_items i, json_each(i.sources_json) s
    WHERE (i.project IS NULL OR i.project = ? OR ?) AND s.type = 'object' AND
      ((i.state = 'active' AND i.priority = 'high' AND json_extract(s.value, '$.hash') <> i.text_hash)
       OR json_extract(s.value, '$.resolvedAt') IS NOT NULL)`);
  for (const row of rows.iterate(project, Number(learning && project === null))) {
    const source = JSON.parse(String(row.source)) as { hash?: unknown; keys?: unknown; lengths?: unknown; resolvedAt?: string };
    const at = source.resolvedAt ?? String(row.happened_at);
    if (Array.isArray(source.lengths)) for (const n of source.lengths) if (Number.isSafeInteger(n) && n > 0 && n <= 32) lengths.add(n);
    for (const key of [source.hash, ...(Array.isArray(source.keys) ? source.keys : [])]) {
      if (digest(key) && (until.get(key) ?? "") < at) until.set(key, at);
    }
  }
  return (text: string, at: string): boolean => {
    if (!until.size || !text) return false;
    const older = (key: string) => (until.get(key) ?? "") > at;
    const matches = (line: string) => older(noteHash(line)) || factKeys(line).some(older);
    for (const key of identifierKeys(text)) if (older(key)) return true;
    if (matches(text) || text.split(/\n+|(?<=[.!?;:])\s+/).some(matches)) return true;
    const words = factWords(text);
    for (const n of lengths) {
      if (n >= words.length) continue;
      for (let i = 0; i <= words.length - n; i++) if (older(orderedKey(words.slice(i, i + n)))) return true;
    }
    return false;
  };
};

/** A shortened observer quote still needs the owner's explicit old value. */
export const replacementQuote = (quote: string, user: string): string => {
  const stem = quote.replace(/\.$/, "");
  const lines = user.trim().split(/(?<=[.!?])\s+|\n+/).filter(line => line.startsWith(`${stem} instead of `));
  return lines.length === 1 ? lines[0]! : quote;
};

/** Do not feed a retired identifier back as part of the next decision. Preserve
 * qualified prose unless we can remove the comparison without losing a condition. */
export const currentFact = (quote: string): string => quote
  .replace(/^I no longer prefer [^.!?]+\. (?=I prefer )/i, "")
  .replace(/ instead of [\p{L}\p{N}_-]+(?:\.[\p{L}\p{N}_-]+)*(\.?)$/iu, "$1");

/** Older corrections kept the verbatim comparison for provenance. Show only
 * the current decision in the next prompt, including a multi-word old value. */
export const recalledFact = (text: string): string => currentFact(text)
  .replace(/^(I prefer [^.!?]+)\. This (?:replaces|supersedes) my (?:standing )?[^.!?]+? preference( for [^.!?]+)?\.?$/i, "$1$2.")
  .replace(/^(.+?) (?:switched from|replaced|superseded) [^.!?]+? (?:to|with) ([^.!?]+)(\.?)$/i, "$1: $2$3")
  .replace(/ (?:instead of|replaces|supersedes|replaced|superseded) [^.!?]+(\.?)$/i, "$1");

/** Topic and citation alone are not authority to retire a decision. */
export const confirmedUpdate = (prior: { text: string; priority: string; topic: string }, quote: string, user: string): boolean => {
  if (/\?|\b(?:if|maybe|might|could|should|would|propose|hypothetical|not|never|still|failed|unresolved|unless|when|will|please|suggest|proposal|example|consider|try|temporarily|once|possibly|reportedly)\b|n['’]t\b/i.test(user)) return false;
  const statement = user.trim().replace(/\.$/, "");
  const cited = quote.replace(/\.$/, "");
  // A preference quote can omit the immediately preceding retraction, never infer it from the topic.
  const replacement = cited === statement ? cited.replace(/^I no longer prefer [^.!?]+\. /i, "") : cited;
  const preference = /^I prefer ([^.!?]+)\. This (?:replaces|supersedes) my (?:standing )?([^.!?]+?) preference( for [^.!?]+)?$/i.exec(replacement);
  if (preference) {
    const retraction = /^I no longer prefer ([^.!?]+)\. /i.exec(statement);
    if (!retraction || statement.slice(retraction[0].length) !== replacement || prior.priority !== "high" || !/^Preference:/i.test(prior.topic)) return false;
    const old = retraction[1]!.toLowerCase();
    const next = preference[1]!.toLowerCase();
    const noun = terms(old).at(-1);
    const previous = /^(?:the owner prefers|i prefer) (.+?)\.?$/i.exec(recalledFact(prior.text));
    return previous?.[1]?.toLowerCase() === old + (preference[3] ?? "").toLowerCase()
      && old !== next && terms(old).length > 1 && terms(next).length > 1 && noun === terms(next).at(-1)
      && terms(preference[2]!).some(word => word === noun || `${word}s` === noun || word.replace(/y$/, "ies") === noun);
  }
  const labeled = prior.priority === "high" && /^Policy (?:change|update): /i.test(statement) && statement.replace(/^Policy (?:change|update): /i, "") === cited;
  if (!labeled && statement !== cited && !statement.split(/(?<=[.!?])\s+|\n+/).some(line => line.trim().replace(/\.$/, "") === cited)) return false;
  const words = new Set(terms(quote));
  const before = prior.priority === "low" ? prior.text.split(/\b(?:blocked|pending|until|awaiting|waiting)\b/i)[0]! : recalledFact(prior.text);
  const subject = terms(before)
    .filter(word => !/^(?:the|is|are|our|we|i|owner|prefers?|uses?|for|from|to|in|on|with|by|must|has|have|now|always|everywhere|project|this|currently|remain[s]?)$/.test(word));
  if (!subject.length || !subject.every(word => words.has(word))) return false;
  if (prior.priority === "low") {
    const completion = /^([^.!?]+?) and (?:the )?([^.!?]+?) (?:is|are) (?:finished|complete|completed|done|resolved|unblocked)\. (?:There (?:is no remaining blocker|are no remaining blockers)|No blockers? remain[s]?)$/i.exec(cited);
    if (completion) {
      const blocked = /^(?:the )?(.+?) (?:is |are )?blocked until (?:the )?(.+?) (arrive|pass|finish|clear|complete)(?:s|es)?\.?$/i.exec(prior.text);
      if (!blocked || blocked[1]!.toLowerCase() !== completion[2]!.toLowerCase()) return false;
      const fulfilled = completion[1]!.toLowerCase().replace(/^the /, "").replace(/ (?:has|have) /, " ");
      return fulfilled === `${blocked[2]} ${blocked[3]!.replace(/e$/i, "")}ed`.toLowerCase();
    }
    const resolved = /^(.*?)\b(?:resolved|unblocked|fixed|cleared|no longer blocked)[.!]?$/i.exec(quote);
    return !!resolved && terms(resolved[1]!).filter(word => !/^(?:the|is|are|now|has|have|been|our)$/.test(word)).join(" ") === subject.join(" ");
  }
  if (prior.priority !== "high" || /[.!?]\s/.test(cited)) return false;
  // Match the rule up to the old value, not just words found somewhere in
  // the quote. A decision about production tests cannot retire production.
  const previous = before.toLowerCase().replace(/\.$/, "").replace(/\bnow /, "");
  const rule = cited.toLowerCase().replace(/\bnow /, "");
  const change = /^(.+?) (instead of|replaces|supersedes|switched from|replaced|superseded) (.+)$/.exec(rule);
  if (!change || labeled && change[2] !== "instead of") return false;
  const swap = /^(?:switched from|replaced|superseded)$/.test(change[2]!) ? /^(.+?) (?:with|to) (.+)$/.exec(change[3]!) : null;
  const oldValue = swap?.[1] ?? change[3]!;
  if (previous !== oldValue && !previous.endsWith(` ${oldValue}`)) return false;
  const prefix = previous.slice(0, -oldValue.length);
  let value: string;
  if (swap) {
    if (prefix.trim().replace(/ uses?$/, "").replace(/:$/, "") !== change[1]) return false;
    value = swap[2]!;
  } else if (prefix && change[1]!.startsWith(prefix)) {
    value = change[1]!.slice(prefix.length);
  } else {
    // A bare tool swap ("pnpm replaces npm") needs a bare prior choice.
    if (prefix !== "we use " && prefix !== "" || !/^(?:replaces|supersedes)$/.test(change[2]!) || /\s/.test(oldValue)) return false;
    value = change[1]!;
  }
  if (!value || value.split(/\s+/).length > oldValue.split(/\s+/).length) return false;
  // Reject an unrelated or ambiguous replacement even if the observer cited
  // the right ID. The old value must leave the current decision.
  const next = recalledFact(cited);
  if (!next || next === cited || /\b(?:instead of|replaces|supersedes|switched from|replaced|superseded)\b/i.test(next)) return false;
  const old = terms(oldValue).filter(word => word !== "the");
  const current = terms(next).filter(word => word !== "the");
  if (!old.length || ` ${current.join(" ")} `.includes(` ${old.join(" ")} `)) return false;
  return subject.slice(-old.length).join(" ") === old.join(" ") && current.some(word => !terms(before).includes(word)
    && !/^(?:the|we|i|now|prefer|use|replaces|supersedes|instead|of|switched|from|replaced|superseded|with|to|for)$/.test(word));
};

type ContextItem = { id: number; topic: string; text: string; text_hash: string; happened_at: string; agent_ids_json: string; priority: string; project: string | null };

/** Mastra's reflection threshold: a log is rewritten once it grows past this, and each call is shown at most this much of it. */
export const reflectTokens = 40_000;

/** Reserve space for framing at the caller. Never cut a fact or its qualifications in half. */
/** A session in a workspace reads that workspace's brain and the member's own brain, never another workspace's. */
export const memoryContext = (database: DatabaseSync, project: string | null, scope: string, render: (item: ContextItem) => string, framing = 0, now = Date.now(), visible?: Set<number>): string => {
  const rows = database.prepare(`SELECT id, topic, text, text_hash, happened_at, agent_ids_json, priority, project, scope,
      (priority = 'high' AND json_array_length(sources_json) > 1) AS corrected FROM memory_items
    WHERE state = 'active' AND (project IS NULL OR project = ?) AND scope IN ('own', ?)
    ORDER BY CASE priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END, project IS NULL, happened_at DESC, id DESC`);
  const seen = new Set<string>();
  const excluded = forgottenEvidence(database, project);
  const retired = retiredEvidence(database, project);
  let remaining = reflectTokens * 4 - framing;
  const lines: string[] = [];
  // SAFETY: named memory_items columns, already scoped and ranked.
  for (const item of rows.iterate(project, scope) as Iterable<ContextItem & { corrected: number; scope: string }>) {
    if (seen.has(item.text_hash) || item.text.length > remaining || !Number.isFinite(Date.parse(item.happened_at)) || excluded(item.text, true) || excluded(item.topic, true)) continue;
    // Low is reserved for temporary blockers. Age out of context, never out of storage.
    if (item.priority === "low" && now - Date.parse(item.happened_at) >= 7 * 86_400_000) continue;
    const text = item.corrected ? recalledFact(item.text) : item.text;
    if (!text || retired(text, item.happened_at) || retired(item.topic, item.happened_at)) continue;
    const line = render({ ...item, text });
    if (line.length + 1 > remaining) continue;
    lines.push(line);
    if (item.project === project && item.scope === scope) visible?.add(item.id);
    seen.add(item.text_hash);
    remaining -= line.length + 1;
    if (remaining <= 0) break;
  }
  return lines.join("\n");
};
