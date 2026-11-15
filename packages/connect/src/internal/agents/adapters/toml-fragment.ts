/**
 * Connect's own lines inside somebody else's TOML file.
 *
 * The file belongs to the owner. Their comments, their spacing and their
 * settings all stay exactly as they wrote them. Connect adds one marked block
 * (files written by older builds hold two) and, on detach, takes back exactly
 * its blocks and nothing else.
 *
 * A whole-file TOML parser is not used, and is not wanted: parsing and
 * re-printing a file rewrites every line in the printer's style, and the owner
 * would find their file reformatted the first time Connect touched it. This
 * works on lines instead, and refuses whenever the lines it can see are not
 * enough to be sure.
 */

import { addressOnThisMachine } from "./local-address.js";

const opens = "# >>> enclavis-connect: managed lines, do not edit >>>";
export const closes = "# <<< enclavis-connect: end of managed lines <<<";
/** How the owner's own line is kept when Connect needs the same key. */
const asideOpens = "# enclavis-connect set this line aside and puts it back on detach: ";

/**
 * The lines Connect writes as its own, named by key and table.
 *
 * Detaching gives back what Connect put there, so it has to know what that
 * looks like. A marked block holding anything else is not Connect's work, and
 * taking it out would take the owner's work with it.
 */

/** A table Connect writes, and the keys it writes inside it. */
export interface TomlOwnedTableV1 {
  readonly name: string;
  /** The keys Connect writes there. A key not named here is somebody else's. */
  readonly keys: readonly string[];
}

export interface TomlOwnV1 {
  /** Top-level keys Connect writes. */
  readonly keys: readonly string[];
  /** Tables Connect writes, each with the keys it writes inside it. */
  readonly tables: readonly TomlOwnedTableV1[];
}

export interface TomlFragmentPlanV1 {
  /** Top-level keys. TOML reads these only before the first table, so that is where they go. */
  readonly preamble: readonly string[];
  /** Whole tables, written after the top-level keys in the same block. */
  readonly tables: readonly string[];
  /** Tables Connect owns. One of these already in the file, unmanaged, is somebody else's. */
  readonly ownedTables: readonly TomlOwnedTableV1[];
  /** Top-level keys Connect owns. The owner's own line of the same name is set aside. */
  readonly ownedKeys: readonly string[];
}

/**
 * Where a table header closes, or nothing when the line does not close one.
 *
 * The last bracket on the line is not the answer: a comment after the header
 * may hold one, and reading that as the end of the header hides the header
 * itself. So the line is read from the start, through its quotes, and the
 * bracket that closes the one it opened with is the end.
 */
const headerEnds = (trimmed: string): number | undefined => {
  let quote: string | undefined;
  let depth = 0;
  for (let at = 0; at < trimmed.length; at += 1) {
    const character = trimmed[at];
    if (quote !== undefined) {
      if (character === "\\" && quote === "\"") { at += 1; continue; }
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") { quote = character; continue; }
    if (character === "[") { depth += 1; continue; }
    if (character === "]") { depth -= 1; if (depth === 0) return at; continue; }
    // A comment starts before this header closed, so the line closes none.
    if (character === "#") return undefined;
  }
  return undefined;
};

/**
 * The table a line opens, with its name when Connect can read one.
 *
 * Nothing means the line opens no table. A name of nothing means it opens one
 * Connect cannot name and does not own, such as an array of tables. Both still
 * end the top of the file, which is the part that decides where Connect's own
 * top-level keys can go.
 */
const tableOn = (line: string): { readonly name: string | undefined; readonly array: boolean } | undefined => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return undefined;
  const closed = headerEnds(trimmed);
  if (closed === undefined || closed <= 0) return undefined;
  // A comment after the closing bracket is the owner's own note. Reading it as
  // part of the line would hide a real table header from Connect, and a key
  // written after that header would land inside the table instead of above it.
  const after = trimmed.slice(closed + 1).trim();
  if (after.length > 0 && !after.startsWith("#")) return undefined;
  const inner = trimmed.slice(1, closed).trim();
  // An array of tables opens with a second bracket. Connect writes none of
  // those, and it is still named, because a file that already holds an array of
  // tables under a name Connect writes is a file Connect must not add to.
  const array = inner.startsWith("[");
  const named = array ? inner.slice(1, inner.lastIndexOf("]")) : inner;
  return { name: named.split(".").map((part) => part.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")).join("."), array };
};

/** The key a line sets, when the whole setting is on that one line. */
const keyOn = (line: string): string | undefined => {
  const trimmed = line.trim();
  if (trimmed.startsWith("#") || trimmed.length === 0) return undefined;
  const sign = trimmed.indexOf("=");
  if (sign <= 0) return undefined;
  const name = trimmed.slice(0, sign).trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1");
  if (!/^[A-Za-z0-9_-]+$/.test(name)) return undefined;
  return name;
};

/** A name no table header can produce, so no key can be read as being inside one. */
const unreadableTable = "\u0000";

/** Where a string that opened before `from` closes on this line, just past its delimiter, or nothing when it runs on. */
const closesAt = (line: string, from: number, delimiter: string): number | undefined => {
  for (let at = from; at < line.length; at += 1) {
    if (delimiter.startsWith("\"") && line[at] === "\\") { at += 1; continue; }
    if (!line.startsWith(delimiter, at)) continue;
    // A string over several lines may end in one or two of its own quotes just before its closing three.
    let end = at + delimiter.length;
    while (delimiter.length === 3 && line[end] === delimiter[0] && end - at < 5) end += 1;
    return end;
  }
  return undefined;
};

/**
 * The string over several lines still open after this line, read the way TOML
 * reads it. Three quotes open one only where a value starts: never inside an
 * ordinary quoted string and never in a comment, so the owner's own note does
 * not hide every line after it.
 */
const openAfter = (line: string, open: string | undefined): string | undefined => {
  let still = open;
  let at = 0;
  while (at < line.length) {
    if (still !== undefined) {
      const end = closesAt(line, at, still);
      if (end === undefined) return still;
      still = undefined;
      at = end;
      continue;
    }
    if (line[at] === "#") return undefined;
    const quote = ['"""', "'''", "\"", "'"].find((delimiter) => line.startsWith(delimiter, at));
    if (quote === undefined) at += 1;
    else if (quote.length === 3) { still = quote; at += 3; }
    else at = closesAt(line, at + 1, quote) ?? line.length;
  }
  return still;
};

/** For each line, whether it sits inside a string over several lines, where it is part of a value and not a header or a setting. */
const insideStrings = (lines: readonly string[]): readonly boolean[] => {
  let open: string | undefined;
  return lines.map((line) => { const inside = open !== undefined; open = openAfter(line, open); return inside; });
};

/**
 * Each line with the table TOML reads it in, the way the agent reading the
 * file does. A table is decided by the last header above a line, never by
 * Connect's marker comments, which TOML does not read. A line inside a string
 * that runs over several lines is part of that value, not a header or a
 * setting, so it is passed over rather than read as one.
 */
const linesInContext = function* (source: string): Generator<{ readonly line: string; readonly table: string; readonly header: ReturnType<typeof tableOn> }> {
  let table = "";
  const lines = source.split("\n");
  const inside = insideStrings(lines);
  for (const [index, line] of lines.entries()) {
    if (inside[index] === true) continue;
    const header = tableOn(line);
    if (header !== undefined) table = header.array || header.name === undefined ? unreadableTable : header.name;
    yield { line, table, header };
  }
};

/**
 * The first setting, by its whole dotted name, that writes inside a table
 * Connect owns from somewhere TOML does not read as that table: a dotted key at
 * the top or under another table, or an inline table over one of Connect's
 * names. With Connect's own table also in the file, TOML reads one name defined
 * twice; without it, the setting is left as part of a table that holds nothing
 * else. Either way Connect cannot add or take out its own table safely.
 */
const dottedIntoOwned = (source: string, owned: readonly string[]): string | undefined => {
  for (const { line, table, header } of linesInContext(source)) {
    if (header !== undefined || owned.includes(table) || table === unreadableTable) continue;
    const name = assignmentOn(line);
    if (name === undefined) continue;
    const path = table === "" ? name : `${table}.${name}`;
    if (owned.some((own) => path === own || path.startsWith(`${own}.`) || own.startsWith(`${path}.`))) return path;
  }
  return undefined;
};

/**
 * Whether a value ends on the line it starts on.
 *
 * A value spread over several lines cannot be set aside by commenting out one
 * of them: the rest would be left behind as broken TOML. When this is false the
 * caller refuses rather than guessing.
 */
const wholeLine = (line: string): boolean => {
  const value = line.slice(line.indexOf("=") + 1).split("#")[0] ?? "";
  const quotes = (value.match(/"/g) ?? []).length;
  const ticks = (value.match(/'/g) ?? []).length;
  if (quotes % 2 !== 0 || ticks % 2 !== 0) return false;
  const opened = (value.match(/[[{]/g) ?? []).length;
  const closed = (value.match(/[\]}]/g) ?? []).length;
  return opened === closed && value.trim().length > 0;
};

/** A TOML basic string, or nothing when the text cannot safely be one. */
export const tomlString = (value: string): string | undefined => {
  // A control character in a value would end the line, or the file, somewhere
  // the reader does not expect. Such a name is refused rather than escaped.
  if (/[\u0000-\u001f\u007f]/.test(value)) return undefined;
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, "\\\"")}"`;
};

/**
 * The file with Connect's blocks taken out and the owner's own lines put back.
 *
 * Nothing means the file cannot be read this way, and Connect leaves it alone.
 * That happens when a block was opened and never closed, which is a file
 * somebody has edited by hand in the middle of Connect's lines; and when one of
 * Connect's own tables holds a line Connect does not write there. Taking that
 * block out would delete their own settings, so Connect will not guess. A whole
 * table of somebody else's after Connect's tables is kept as it stands: only
 * the markers and Connect's own lines go.
 */
export const stripTomlFragment = (source: string | undefined, ours: TomlOwnV1): string | undefined => {
  if (source === undefined) return "";
  if (dottedIntoOwned(source, ours.tables.map((table) => table.name)) !== undefined) return undefined;
  const keys = new Set(ours.keys);
  const tables = new Map(ours.tables.map((table) => [table.name, new Set(table.keys)] as const));
  const kept: string[] = [];
  let inside = false;
  /** The keys allowed where the marked block is currently writing. */
  let within: ReadonlySet<string> | undefined;
  /** Whether this block has already held one of Connect's tables. */
  let ownTableSeen = false;
  /** Whether the block is inside a table that is not Connect's. */
  let foreign = false;
  for (const line of source.split("\n")) {
    if (line.trim() === opens) { if (inside) return undefined; inside = true; within = undefined; ownTableSeen = false; foreign = false; continue; }
    if (line.trim() === closes) { if (!inside) return undefined; inside = false; continue; }
    if (inside) {
      const table = tableOn(line);
      if (table !== undefined) {
        within = table.array || table.name === undefined ? undefined : tables.get(table.name);
        if (within !== undefined) { ownTableSeen = true; foreign = false; continue; }
        // An agent that rewrites the file prints a table it adds after the last
        // table it read, which can be inside Connect's block, after or between
        // Connect's tables. Such a table is the agent's and is kept whole; the
        // next write puts it below the block. Above Connect's tables, or under
        // one of Connect's own names, it is not that, and the block is left
        // alone: a dotted key under a table above can still set Connect's.
        if (!ownTableSeen || [...tables.keys()].some((name) => table.name === name || table.name?.startsWith(`${name}.`) === true || name.startsWith(`${table.name}.`))) return undefined;
        foreign = true;
        kept.push(line);
        continue;
      }
      if (foreign) { kept.push(line); continue; }
      const trimmed = line.trim();
      if (trimmed.length === 0) continue;
      // Connect writes no comment of its own inside a block, so a comment here
      // is somebody's own words. Taking the block out would take them with it.
      if (trimmed.startsWith("#")) return undefined;
      const key = keyOn(line);
      // Every line in the block has to be a line Connect writes, named where
      // Connect writes it. A key inside one of Connect's tables that Connect
      // does not write there is somebody else's setting.
      if (key === undefined) return undefined;
      if (!(within ?? keys).has(key)) return undefined;
      continue;
    }
    // Only a line that is itself one of Connect's set-aside comments is put
    // back, and only when what it holds is a setting Connect sets aside. The
    // same words inside somebody's own value, or in front of their own text,
    // stay exactly as they wrote them.
    const trimmed = line.trim();
    if (trimmed.startsWith(asideOpens)) {
      const restored = line.slice(line.indexOf(asideOpens) + asideOpens.length);
      const key = keyOn(restored);
      if (key !== undefined && keys.has(key)) { kept.push(restored); continue; }
    }
    kept.push(line);
  }
  if (inside) return undefined;
  return kept.join("\n");
};

/**
 * The owner's setting, by its dotted name, that stops Connect writing its
 * block into a file already stripped of Connect's lines: a table under a name
 * Connect owns, or a top-level setting Connect sets aside that runs over more
 * than one line. Nothing when there is none.
 */
export const tomlFragmentClash = (base: string, ours: TomlOwnV1): string | undefined => {
  const dotted = dottedIntoOwned(base, ours.tables.map((table) => table.name));
  if (dotted !== undefined) return dotted;
  const owned = new Set(ours.tables.map((table) => table.name));
  const ownedKeys = new Set(ours.keys);
  let beforeTables = true;
  const lines = base.split("\n");
  const inside = insideStrings(lines);
  for (const [index, line] of lines.entries()) {
    if (inside[index] === true) continue;
    const table = tableOn(line);
    if (table !== undefined) {
      beforeTables = false;
      if (table.name !== undefined && owned.has(table.name)) return table.name;
      continue;
    }
    const key = beforeTables ? keyOn(line) : undefined;
    if (key !== undefined && ownedKeys.has(key) && !wholeLine(line)) return key;
  }
  return undefined;
};

/**
 * The owner's setting, by its dotted name, that stops Connect writing or taking
 * out its lines in this file as it stands: one that writes inside Connect's
 * tables from outside them, then any clash `tomlFragmentClash` finds once
 * Connect's own lines are out. Nothing when there is none.
 */
export const tomlFragmentConflict = (source: string | undefined, ours: TomlOwnV1): string | undefined => {
  if (source === undefined) return undefined;
  const dotted = dottedIntoOwned(source, ours.tables.map((table) => table.name));
  if (dotted !== undefined) return dotted;
  const base = stripTomlFragment(source, ours);
  return base === undefined ? undefined : tomlFragmentClash(base, ours);
};

/**
 * The whole file as Connect would write it.
 *
 * Nothing means Connect will not write it: the file already has a table of a
 * name Connect owns and did not put there, or a setting Connect needs is spread
 * over lines it cannot safely move. Either way the answer is to leave the
 * owner's file alone and tell them.
 */
export const writeTomlFragment = (source: string | undefined, plan: TomlFragmentPlanV1): string | undefined => {
  // Writing starts from the file without Connect's lines, so writing twice
  // gives the same file rather than a file with two of everything.
  const ours = { keys: plan.ownedKeys, tables: plan.ownedTables };
  const base = stripTomlFragment(source, ours);
  if (base === undefined || tomlFragmentClash(base, ours) !== undefined) return undefined;
  const lines = base.split("\n");
  const ownedKeys = new Set(plan.ownedKeys);
  // A line inside the owner's string over several lines is their text: Connect
  // neither puts its block there nor sets it aside, whatever it looks like.
  const inside = insideStrings(lines);

  let firstTable = lines.length;
  for (const [index, line] of lines.entries()) {
    if (inside[index] !== true && tableOn(line) !== undefined && index < firstTable) firstTable = index;
  }

  const before: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (index >= firstTable) break;
    const key = inside[index] === true ? undefined : keyOn(line);
    if (key !== undefined && ownedKeys.has(key)) {
      before.push(`${asideOpens}${line}`);
      continue;
    }
    before.push(line);
  }

  const body = [...before, ...lines.slice(firstTable)];
  // Not one line of the owner's is added, moved or taken away. Blank lines
  // around the blocks would read better, and they are not written: a blank line
  // Connect added and a blank line the owner typed look the same, so detaching
  // could not tell them apart and would hand back a file that had drifted by a
  // line every time. The marker comments are loud enough on their own.
  //
  // The last line is where a file that ends in a newline shows it. Connect's
  // block goes before it, so the file it gives back ends the way it started.
  //
  // The one block sits before the first table, and its tables go there too.
  // An agent that rewrites the file through a TOML printer keeps a comment
  // that ends the file at the end, after every table it adds, so a block
  // ending the file would take in the agent's next table. A closing marker
  // followed by a table travels with that table instead, and what the agent
  // adds lands after it.
  const tail = body.at(-1) === "" ? 1 : 0;
  const insertAt = Math.min(firstTable, body.length - tail);
  const composed = [...body.slice(0, insertAt), opens, ...plan.preamble, ...plan.tables, closes, ...body.slice(insertAt)];
  return composed.join("\n");
};

/** The name a line assigns, dotted parts joined, or nothing when it assigns none. */
const assignmentOn = (line: string): string | undefined => {
  const trimmed = line.trim();
  if (trimmed.startsWith("#") || trimmed.length === 0) return undefined;
  const sign = trimmed.indexOf("=");
  if (sign <= 0) return undefined;
  const name = trimmed.slice(0, sign).trim();
  if (!/^[A-Za-z0-9_."'.-]+$/.test(name)) return undefined;
  return name.split(".").map((part) => part.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")).join(".");
};

/** What a line assigns, with any comment after the value left off. */
const valueOn = (line: string): string => {
  const rest = line.slice(line.indexOf("=") + 1);
  let quote: string | undefined;
  for (let at = 0; at < rest.length; at += 1) {
    const character = rest[at];
    if (quote !== undefined) {
      if (character === "\\" && quote === "\"") { at += 1; continue; }
      if (character === quote) quote = undefined;
      continue;
    }
    if (character === "\"" || character === "'") { quote = character; continue; }
    if (character === "#") return rest.slice(0, at).trim();
  }
  return rest.trim();
};

/**
 * The value this file finally gives a key, as the agent reading it would.
 *
 * Whether a file sends an agent to Connect is decided by what the agent reads,
 * not by what text the file happens to hold. A setting inside a comment sets
 * nothing. A setting written twice is the second one. A setting Connect cannot
 * read whole is answered as nothing at all, so a caller that needs certainty
 * gets none rather than a guess.
 */
export const tomlValueAt = (source: string, path: string): string | undefined => {
  let found: string | undefined;
  for (const { line, table, header } of linesInContext(source)) {
    if (header !== undefined) continue;
    const name = assignmentOn(line);
    if (name === undefined) continue;
    if ((table === "" ? name : `${table}.${name}`) !== path) continue;
    if (!wholeLine(line)) return undefined;
    found = valueOn(line);
  }
  return found;
};

/** One whole-line TOML value as data, or nothing when it is not plain strings, numbers, booleans, arrays or inline tables. */
const tomlData = (value: string): unknown => {
  const json = value
    .replace(/'([^']*)'/g, (_, inner: string) => JSON.stringify(inner))
    .replace(/([{,]\s*)(?:"([^"]+)"|([A-Za-z0-9_-]+))\s*=/g, (_, before: string, quoted?: string, bare?: string) => `${before}${JSON.stringify(quoted ?? bare)}:`)
    .replace(/,\s*([\]}])/g, "$1");
  try { return JSON.parse(json) as unknown; } catch { return undefined; }
};

/**
 * Every table's settings, read the way `tomlValueAt` reads one key. A value
 * spread over several lines, or one this cannot read as data, is left out.
 */
export const tomlTables = (source: string): ReadonlyMap<string, Readonly<Record<string, unknown>>> => {
  const tables = new Map<string, Record<string, unknown>>();
  for (const { line, table, header } of linesInContext(source)) {
    if (header !== undefined) continue;
    const name = assignmentOn(line);
    if (name === undefined || !wholeLine(line)) continue;
    const value = tomlData(valueOn(line));
    if (value !== undefined) tables.set(table, { ...tables.get(table), [name]: value });
  }
  return tables;
};

/** Whether a TOML string value names an address at this origin, and nothing else. */
/**
 * Whether this value is a plain string naming an address on this machine.
 *
 * Used where the address Connect served on is no longer known, so the question
 * cannot be "is this Connect" and has to be "could this only be something
 * local". A public address is somebody else's, whatever it is called.
 */
export const tomlUrlOnThisMachine = (value: string | undefined): boolean => {
  if (value === undefined) return false;
  const text = /^"([^"\\]*)"$/.exec(value)?.[1] ?? /^'([^']*)'$/.exec(value)?.[1];
  return text !== undefined && addressOnThisMachine(text);
};

export const tomlUrlAtOrigin = (value: string | undefined, origin: string): boolean => {
  if (value === undefined) return false;
  // Only a plain string is read. An escaped or otherwise clever spelling of the
  // same address is a spelling Connect will not vouch for.
  const text = /^"([^"\\]*)"$/.exec(value)?.[1] ?? /^'([^']*)'$/.exec(value)?.[1];
  if (text === undefined) return false;
  try { return new URL(text).origin === new URL(origin).origin; } catch { return false; }
};

/**
 * Whether these bytes still hold Connect's lines.
 *
 * A block opens on a line of its own, and only there. The same words inside
 * somebody's own value, or in front of their own text, open nothing, and this
 * has to read them the way the stripper above does, or Connect would claim a
 * file as its own that it would then refuse to take anything out of.
 */
export const holdsTomlFragment = (source: string | undefined): boolean =>
  source !== undefined && source.split("\n").some((line) => line.trim() === opens);

/**
 * Remove one known legacy table, but only when its complete body is the exact
 * shape Connect used to write.  This is intentionally stricter than the
 * marked-fragment stripper: an unmarked table has no ownership marker, so an
 * unknown key or value makes it somebody else's configuration.
 */
export const stripExactUnmarkedTomlTable = (source: string | undefined, tableName: string, expected: Readonly<Record<string, string>>): string | undefined => {
  if (source === undefined) return source;
  const lines = source.split("\n");
  const expectedKeys = new Set(Object.keys(expected));
  let start = -1;
  let end = lines.length;
  let active = false;
  let insideMarked = false;
  const seen = new Set<string>();
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === opens) { insideMarked = true; if (active) return undefined; continue; }
    if (trimmed === closes) { insideMarked = false; if (active) return undefined; continue; }
    const table = tableOn(line);
    if (table !== undefined) {
      if (active) { end = index; active = false; }
      if (table.name !== tableName) continue;
      if (insideMarked || table.array || start >= 0 || trimmed !== `[${tableName}]`) return undefined;
      start = index;
      active = true;
      continue;
    }
    if (!active) continue;
    if (trimmed.length === 0) continue;
    if (trimmed.startsWith("#") || line.includes("#")) return undefined;
    const key = keyOn(line);
    if (key === undefined || !expectedKeys.has(key) || seen.has(key) || !wholeLine(line) || valueOn(line) !== expected[key]) return undefined;
    seen.add(key);
  }
  if (active) end = lines.length;
  if (start < 0) return source;
  if (seen.size !== expectedKeys.size) return undefined;
  return [...lines.slice(0, start), ...lines.slice(end)].join("\n");
};

/**
 * Where Connect's marked blocks sit, by line number from one, and the lines it
 * set aside. Each block runs from its opening marker to its closing one.
 */
export const tomlFragmentLines = (source: string | undefined): readonly { readonly from: number; readonly to: number; readonly aside: boolean }[] => {
  const found: { from: number; to: number; aside: boolean }[] = [];
  let open: number | undefined;
  for (const [index, line] of (source ?? "").split("\n").entries()) {
    const trimmed = line.trim();
    if (trimmed === opens) open = index + 1;
    else if (trimmed === closes && open !== undefined) { found.push({ from: open, to: index + 1, aside: false }); open = undefined; }
    else if (open === undefined && trimmed.startsWith(asideOpens)) found.push({ from: index + 1, to: index + 1, aside: true });
  }
  return found;
};

/** One table inside Connect's block: where its lines run, from its header up to the next, and what it sets. */
export interface TomlMarkedTableV1 { readonly name: string; readonly from: number; readonly to: number; readonly values: Readonly<Record<string, string>> }

/**
 * The tables inside Connect's marked blocks, read by name and setting, with
 * line numbers from the start of the file. A file may hold more than one block:
 * Codex keeps top level settings ahead of any table, so Connect's own top line
 * sits in a block of its own. Nothing when the file holds no block, a block
 * that does not close, or a table named twice, or when a table holds a line
 * that is not one whole setting or a blank line, so a caller that rewrites
 * these tables never rewrites a line it did not read.
 */
export const tomlMarkedTables = (source: string | undefined): readonly TomlMarkedTableV1[] | undefined => {
  const lines = (source ?? "").split("\n");
  const tables: { name: string; from: number; to: number; values: Record<string, string> }[] = [];
  let open: number | undefined;
  for (const [index, line] of lines.entries()) {
    const trimmed = line.trim();
    if (trimmed === opens) { if (open !== undefined) return undefined; open = index; continue; }
    if (trimmed === closes) {
      if (open === undefined) return undefined;
      const last = tables.at(-1); if (last !== undefined && last.from > open) last.to = index;
      open = undefined; continue;
    }
    if (open === undefined) continue;
    const header = tableOn(line);
    if (header !== undefined) {
      if (header.array || header.name === undefined || tables.some((table) => table.name === header.name)) return undefined;
      const last = tables.at(-1); if (last !== undefined && last.from > open) last.to = index;
      tables.push({ name: header.name, from: index, to: index + 1, values: {} });
      continue;
    }
    const table = tables.at(-1);
    if (table === undefined || table.from < open || trimmed.length === 0) continue;
    const key = keyOn(line);
    if (key === undefined || !wholeLine(line) || Object.hasOwn(table.values, key)) return undefined;
    table.values[key] = valueOn(line);
  }
  if (open !== undefined || !lines.some((line) => line.trim() === opens)) return undefined;
  return tables;
};
