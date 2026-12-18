/** Secret shapes Brain never keeps. Each match becomes [secret]. */
const shapes: readonly RegExp[] = [
  /-----BEGIN [A-Z ]+-----[\s\S]*?(?:-----END [A-Z ]+-----|$)/g,
  /\bsk-ant-[A-Za-z0-9_-]{8,}/g,
  /\bsk-[A-Za-z0-9_-]{16,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bxox[abprs]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}/g,
  /\bec[a-z]_[A-Za-z0-9_-]{16,}/g,
];
/** The value after a key that names a secret, such as token=, password: or "secret": "...". */
const named = /((?:\b|_)(?:pass(?:word|wd)?|(?:access[_-]?|refresh[_-]?)?token|secret|api[_-]?key|access[_-]?key|private[_-]?key|client[_-]?secret)["']?\s*[=:]\s*)("(?:\\.|[^"\\\n])*"|'(?:\\.|[^'\\\n])*'|[^\s,;}]+)/gi;
const bearer = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const run = /[A-Za-z0-9_+=-]{32,}/g;

/** Bits per character, for telling a random key from a long word. */
const entropy = (text: string): number => {
  const counts = new Map<string, number>();
  for (const character of text) counts.set(character, (counts.get(character) ?? 0) + 1);
  let bits = 0;
  for (const count of counts.values()) { const share = count / text.length; bits -= share * Math.log2(share); }
  return bits;
};

/** The text with every secret shape replaced. Runs before storage and again on what the observer writes. */
export const redactSecrets = (text: string): string => shapes
  .reduce((current, shape) => current.replace(shape, "[secret]"), text)
  .replace(bearer, "$1[secret]")
  .replace(named, (_whole, key: string, value: string) => value === "[secret]" ? `${key}${value}` : `${key}[secret]`)
  .replace(run, (found) => /\d/.test(found) && /[A-Za-z]/.test(found) && entropy(found) >= 3.5 ? "[secret]" : found);
