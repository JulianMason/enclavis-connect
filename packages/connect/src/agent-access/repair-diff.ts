/**
 * The change a repair makes to one file, line by line, with every secret hidden.
 *
 * What leaves here is shown in the Connect window, so a key, a token or a
 * password in the owner's file never travels with it: each line is cleaned
 * before it is kept, whether Connect wrote it or the owner did.
 */
import { shownPath } from "../internal/agents/adapters/owned-file.js";
import type { RepairDiffLineV1, RepairFileV1 } from "../contracts/types.js";
import type { AgentAdapter, AgentInstallationV1 } from "../internal/agents/agent-adapter.js";

/** The one text a hidden value becomes. */
export const HIDDEN = "[hidden]";

const secretName = /api[_-]?key|apikey|token|secret|passw(?:or)?d|authorization|bearer|credential|private[_-]?key|access[_-]?key|cookie|signature/i;
const plainValue = /^(?:true|false|null|-?\d+(?:\.\d+)?)$/;
// A setting that names the variable a token is read from holds that name, not the token.
const envName = /env[_-]?(?:var|name)?$/i;
const envValue = /^(["']?)[A-Z_][A-Z0-9_]*\1$/;
const hideValue = (value: string): string => value.startsWith("\"") ? `"${HIDDEN}"` : value.startsWith("'") ? `'${HIDDEN}'` : HIDDEN;

/** One line with every value that may be a secret replaced by HIDDEN. */
export const hideSecrets = (text: string): string => text
  // A value under a name that says it is a secret: JSON, TOML, YAML, env files and headers alike.
  .replace(/(["']?)([A-Za-z0-9_.-]+)\1(\s*[:=]\s*)("(?:\\.|[^"\\])*"|'[^']*'|[^\s,;#{}[\]]+(?:[ \t]+[^\s,;#{}[\]]+)*)/g, (whole, quote: string, name: string, between: string, value: string) =>
    secretName.test(name) && !plainValue.test(value) && !(envName.test(name) && envValue.test(value)) ? `${quote}${name}${quote}${between}${hideValue(value)}` : whole)
  .replace(/\b(Bearer|Basic|Token)\s+(?!\[hidden\])[A-Za-z0-9._~+/=-]+/gi, `$1 ${HIDDEN}`)
  .replace(/(\/\/[^/\s:@]+:)[^@\s/]+@/g, `$1${HIDDEN}@`)
  .replace(/([?&](?:key|token|api_key|apikey|access_token|secret|sig|signature|password)=)[^&\s"'#]+/gi, `$1${HIDDEN}`)
  // Key shapes that need no name around them.
  .replace(/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}|\bgh[pousr]_[A-Za-z0-9]{20,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAKIA[0-9A-Z]{16}\b|\bAIza[0-9A-Za-z_-]{35}|\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]*/g, HIDDEN)
  // A long unbroken run of key characters, such as a pass or a sealed blob, is treated as a secret.
  .replace(/(?<![A-Za-z0-9_/.-])[A-Za-z0-9_+=-]{40,}(?![A-Za-z0-9_/.-])/g, HIDDEN);

const linesOf = (text: string | undefined): string[] => {
  if (text === undefined || text === "") return [];
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
};

type Step = { readonly kind: RepairDiffLineV1["kind"]; readonly before: number; readonly after: number; readonly text: string };

/** Every line of both texts, in order, as kept, taken out or put in. */
const walk = (before: readonly string[], after: readonly string[]): Step[] => {
  let head = 0;
  while (head < before.length && head < after.length && before[head] === after[head]) head++;
  let tail = 0;
  while (tail < before.length - head && tail < after.length - head && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail++;
  const a = before.slice(head, before.length - tail);
  const b = after.slice(head, after.length - tail);
  const steps: Step[] = before.slice(0, head).map((text, at) => ({ kind: "same", before: at + 1, after: at + 1, text }));
  // ponytail: a plain table of common lines; a middle past a million cells is shown as all out, then all in.
  if (a.length * b.length > 1_000_000) {
    a.forEach((text, at) => steps.push({ kind: "del", before: head + at + 1, after: head, text }));
    b.forEach((text, at) => steps.push({ kind: "add", before: head + a.length, after: head + at + 1, text }));
  } else {
    const width = b.length + 1;
    const common = new Uint32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i--) for (let j = b.length - 1; j >= 0; j--) common[i * width + j] = a[i] === b[j] ? common[(i + 1) * width + j + 1]! + 1 : Math.max(common[(i + 1) * width + j]!, common[i * width + j + 1]!);
    let i = 0, j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) { steps.push({ kind: "same", before: head + i + 1, after: head + j + 1, text: a[i]! }); i++; j++; }
      else if (i < a.length && (j === b.length || common[(i + 1) * width + j]! >= common[i * width + j + 1]!)) { steps.push({ kind: "del", before: head + i + 1, after: head + j, text: a[i]! }); i++; }
      else { steps.push({ kind: "add", before: head + i, after: head + j + 1, text: b[j]! }); j++; }
    }
  }
  before.slice(before.length - tail).forEach((text, at) => steps.push({ kind: "same", before: before.length - tail + at + 1, after: after.length - tail + at + 1, text }));
  return steps;
};

const around = 3;
const mostLines = 400;

/** The change from one text to the other, with three lines of context and every secret hidden. */
export const fileChange = (path: string, before: string | undefined, after: string | undefined, excerpt = false): RepairFileV1 | undefined => {
  if (before === after) return undefined;
  const steps = walk(linesOf(before), linesOf(after));
  const changed = steps.map((step, at) => step.kind === "same" ? -1 : at).filter((at) => at >= 0);
  const near = (at: number): boolean => changed.some((place) => Math.abs(place - at) <= around);
  const lines = steps.filter((step, at) => step.kind !== "same" || near(at)).slice(0, mostLines)
    .map((step) => ({ kind: step.kind, line: step.kind === "del" ? step.before : step.after, text: hideSecrets(step.text) }));
  return { path: shownPath(path), fresh: before === undefined, added: steps.filter((step) => step.kind === "add").length, removed: steps.filter((step) => step.kind === "del").length, lines, ...(excerpt ? { excerpt: true as const } : {}) };
};

/** The files a write changes, from the source Connect read to the bytes it wrote. */
export const changedFiles = (adapter: AgentAdapter, installation: AgentInstallationV1, source: string | undefined, bytes: string | undefined): RepairFileV1[] => {
  const split: NonNullable<AgentAdapter["sourceFiles"]> = adapter.sourceFiles ?? ((_installation, text) => [{ path: installation.configPath, text }]);
  const before = split(installation, source);
  return split(installation, bytes).flatMap((file, at) => fileChange(file.path, before[at]?.text, file.text, file.excerpt === true) ?? []);
};
