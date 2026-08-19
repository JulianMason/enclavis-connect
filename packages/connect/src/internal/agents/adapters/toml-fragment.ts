/**
 * Connect's own lines inside somebody else's TOML file.
 *
 * The file belongs to the owner. Their comments, their spacing and their
 * settings all stay exactly as they wrote them. Connect adds two marked blocks
 * and, on detach, takes back exactly those blocks and nothing else.
 *
 * A whole-file TOML parser is not used, and is not wanted: parsing and
 * re-printing a file rewrites every line in the printer's style, and the owner
 * would find their file reformatted the first time Connect touched it. This
 * works on lines instead, and refuses whenever the lines it can see are not
 * enough to be sure.
 */
const opens = "# >>> enclavis-connect: managed lines, do not edit >>>";
const closes = "# <<< enclavis-connect: end of managed lines <<<";
/** How the owner's own line is kept when Connect needs the same key. */
const asideOpens = "# enclavis-connect set this line aside and puts it back on detach: ";

/**
 * The lines Connect writes as its own, named by key and table.
 *
 * Detaching gives back what Connect put there, so it has to know what that
 * looks like. A marked block holding anything else is not Connect's work, and
 * taking it out would take the owner's work with it.
 */
export interface TomlOwnV1 {
  /** Top-level keys Connect writes. */
  readonly keys: readonly string[];
  /** Tables Connect writes. Every key inside one of these is Connect's own. */
  readonly tables: readonly string[];
}

export interface TomlFragmentPlanV1 {
  /** Top-level keys. TOML reads these only before the first table, so that is where they go. */
  readonly preamble: readonly string[];
  /** Whole tables, written at the end of the file. */
  readonly tables: readonly string[];
  /** Table names Connect owns. One of these already in the file, unmanaged, is somebody else's. */
  readonly ownedTables: readonly string[];
  /** Top-level keys Connect owns. The owner's own line of the same name is set aside. */
  readonly ownedKeys: readonly string[];
}

/**
 * The table a line opens, with its name when Connect can read one.
 *
 * Nothing means the line opens no table. A name of nothing means it opens one
 * Connect cannot name and does not own, such as an array of tables. Both still
 * end the top of the file, which is the part that decides where Connect's own
 * top-level keys can go.
 */
const tableOn = (line: string): { readonly name: string | undefined } | undefined => {
  const trimmed = line.trim();
  if (!trimmed.startsWith("[")) return undefined;
  const closed = trimmed.lastIndexOf("]");
  if (closed <= 0) return undefined;
  // A comment after the closing bracket is the owner's own note. Reading it as
  // part of the line would hide a real table header from Connect, and a key
  // written after that header would land inside the table instead of above it.
  const after = trimmed.slice(closed + 1).trim();
  if (after.length > 0 && !after.startsWith("#")) return undefined;
  const inner = trimmed.slice(1, closed).trim();
  // An array of tables opens with a second bracket. Connect owns none of those.
  if (inner.startsWith("[")) return { name: undefined };
  return { name: inner.split(".").map((part) => part.trim().replace(/^"(.*)"$/, "$1").replace(/^'(.*)'$/, "$1")).join(".") };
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
 * somebody has edited by hand in the middle of Connect's lines; and when a
 * marked block holds a line Connect does not write, which is a file where
 * somebody typed the markers themselves. Taking that block out would delete
 * their own settings, so Connect will not guess.
 */
export const stripTomlFragment = (source: string | undefined, ours: TomlOwnV1): string | undefined => {
  if (source === undefined) return "";
  const keys = new Set(ours.keys);
  const tables = new Set(ours.tables);
  const kept: string[] = [];
  let inside = false;
  /** The table the marked block is currently writing into. */
  let within: string | undefined;
  for (const line of source.split("\n")) {
    if (line.trim() === opens) { if (inside) return undefined; inside = true; within = undefined; continue; }
    if (line.trim() === closes) { if (!inside) return undefined; inside = false; continue; }
    if (inside) {
      const trimmed = line.trim();
      if (trimmed.length === 0 || trimmed.startsWith("#")) continue;
      const table = tableOn(line);
      if (table !== undefined) {
        if (table.name === undefined || !tables.has(table.name)) return undefined;
        within = table.name;
        continue;
      }
      const key = keyOn(line);
      // Inside one of Connect's own tables every key is Connect's. Above the
      // first table, only the keys Connect writes by name are.
      if (key === undefined) return undefined;
      if (within === undefined && !keys.has(key)) return undefined;
      continue;
    }
    const aside = line.indexOf(asideOpens);
    if (aside >= 0) { kept.push(line.slice(aside + asideOpens.length)); continue; }
    kept.push(line);
  }
  if (inside) return undefined;
  return kept.join("\n");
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
  const base = stripTomlFragment(source, { keys: plan.ownedKeys, tables: plan.ownedTables });
  if (base === undefined) return undefined;
  const lines = base.split("\n");
  const owned = new Set(plan.ownedTables);
  const ownedKeys = new Set(plan.ownedKeys);

  let firstTable = lines.length;
  for (const [index, line] of lines.entries()) {
    const table = tableOn(line);
    if (table === undefined) continue;
    if (table.name !== undefined && owned.has(table.name)) return undefined;
    if (index < firstTable) firstTable = index;
  }

  const before: string[] = [];
  for (const [index, line] of lines.entries()) {
    if (index >= firstTable) break;
    const key = keyOn(line);
    if (key !== undefined && ownedKeys.has(key)) {
      if (!wholeLine(line)) return undefined;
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
  const tail = body.at(-1) === "" ? 1 : 0;
  const insertAt = Math.min(firstTable, body.length - tail);
  const composed = [
    ...body.slice(0, insertAt),
    opens, ...plan.preamble, closes,
    ...body.slice(insertAt, body.length - tail),
    opens, ...plan.tables, closes,
    ...body.slice(body.length - tail),
  ];
  return composed.join("\n");
};

/** Whether these bytes still hold Connect's lines. */
export const holdsTomlFragment = (source: string | undefined): boolean => source !== undefined && source.includes(opens);
