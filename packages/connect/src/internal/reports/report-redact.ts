import { homedir, hostname, userInfo } from "node:os";
import { scrubText } from "../upstream/otlp-export.js";

/* Common key shapes. A match becomes [key]. */
const KEY_PATTERNS: readonly RegExp[] = [
  /\becd_[A-Za-z0-9_-]{8,}/g,
  /\b(?:sk|pk|rk)-[A-Za-z0-9_-]{8,}/g,
  /\bgh[pousr]_[A-Za-z0-9]{16,}/g,
  /\bgithub_pat_[A-Za-z0-9_]{16,}/g,
  /\bxox[abposr]-[A-Za-z0-9-]{8,}/g,
  /\bAKIA[0-9A-Z]{16}\b/g,
  /\bAIza[0-9A-Za-z_-]{20,}/g,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b[0-9a-f]{24,}\b/gi,
  /\b(?:bearer|basic)\s+[^\s"',;]{8,}/gi,
  /(?:token|key|apikey|api_key|password|passwd|pass|secret|cookie|session|authorization)["']?\s*[:=]\s*["']?[^\s"',;]{4,}/gi,
];

/*
 * Any absolute path: POSIX, a home folder, a Windows drive or a UNC share.
 * Folders before the last may hold spaces, so a profile name with a space is
 * caught whole.
 */
const PATH = /(?:\b[A-Za-z]:[\\/]+|(?<![\w\\])\\{2,}[\w.$-]+\\+|~[\\/]+|(?<![\w.~\\/])\/+)(?=[^\s\\/"'`])(?:[^\\/\r\n"'`:*?<>|]+[\\/]+)*[^\\/\s"'`:*?<>|()]*/g;

const escape = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const own = (): readonly string[] => {
  const names: string[] = [];
  try { names.push(hostname().replace(/\.local$/, "")); } catch { /* none */ }
  try { names.push(userInfo().username); } catch { /* none */ }
  return names.filter((name) => name.length >= 3);
};

/**
 * Keeps a line's meaning and drops what could be private: addresses, host
 * names, paths outside the app, quoted text, emails, the device and person
 * names, and anything that reads as a key. Prompts, answers and tool data are
 * never handed to it; quoted text is dropped in case a message carries some.
 */
export const redactText = (text: string): string => {
  let out = text
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s"'<>)]+/gi, "[address]")
    .replace(/\b\d{1,3}(?:\.\d{1,3}){3}(?::\d+)?\b/g, "[address]")
    .replace(/\b(?:[0-9a-f]{1,4}:){4,7}[0-9a-f]{1,4}\b|\b(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}\b)?|(?<![\w:])::(?:ffff:)?[0-9a-f.]{1,15}\b/gi, "[address]")
    .replace(/\b(ENOTFOUND|EAI_AGAIN|ECONNREFUSED|ECONNRESET|ETIMEDOUT|EHOSTUNREACH|getaddrinfo \w+)\s+\S+/g, "$1 [host]")
    .replace(PATH, (path) => appPath(path) ?? "[path]")
    .replace(/"[^"\n]*"/g, (quoted) => `"[${quoted.length - 2} chars]"`)
    .replace(/`[^`\n]*`/g, (quoted) => `\`[${quoted.length - 2} chars]\``)
    .replace(/'[^'\n]*'/g, (quoted) => /^'[A-Za-z_$][\w$.]{0,40}'$/.test(quoted) ? quoted : `'[${quoted.length - 2} chars]'`);
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, "[key]");
  for (const name of own()) out = out.replace(new RegExp(`\\b${escape(name)}\\b`, "gi"), "[name]");
  return scrubText(out);
};

/**
 * Keeps a settings or error line readable for the owner's own model: setting names and quoted words stay,
 * and keys, tokens, emails, the device and person names and every path in a home folder go.
 */
export const redactLine = (text: string): string => {
  const home = homedir();
  let out = (home.length > 1 ? text.split(home).join("~") : text)
    .replace(/(?:~(?=[\\/])|\/Users\/[^\s/"'`]+|\/home\/[^\s/"'`]+)(?:[\\/][^\s"'`,;)]*)?/g, "[path]");
  for (const pattern of KEY_PATTERNS) out = out.replace(pattern, "[key]");
  for (const name of own()) out = out.replace(new RegExp(`\\b${escape(name)}\\b`, "gi"), "[name]");
  return scrubText(out);
};

/* A path inside the app, from its own folder on; anything else is not the app's. */
const appPath = (path: string): string | undefined => {
  const unix = path.replace(/\\/g, "/");
  const modules = unix.lastIndexOf("/node_modules/");
  if (modules >= 0) return unix.slice(modules + 1);
  const inside = /\/((?:packages|apps)\/[\w.-]+\/(?:src|dist|test)\/[^\s]*)$/.exec(unix) ?? /\/((?:dist|lib)\/[\w./-]+\.(?:js|mjs|cjs|ts))$/.exec(unix) ?? /\.app\/(Contents\/[^\s]*)$/.exec(unix);
  return inside?.[1];
};

/** The stack's frames, each path made relative to the app. A frame outside the app keeps its line and column only. */
export const appFrames = (stack: string | undefined): readonly string[] => (stack ?? "").split("\n")
  .filter((line) => /^\s+at\s/.test(line))
  .slice(0, 12)
  .map((line) => {
    const framed = /^\s+at\s+(?:(.+?)\s+\()?(?:file:\/\/)?(.+?):(\d+):(\d+)\)?$/.exec(line);
    if (framed === null) return redactText(line.trim()).slice(0, 200);
    const [, name, path = "", row, column] = framed;
    const where = path.startsWith("node:") ? path : appPath(path) ?? "[outside the app]";
    const fn = name === undefined ? "" : `${redactText(name).replace(/\s+/g, " ").slice(0, 80)} `;
    return `at ${fn}(${where}:${row}:${column})`;
  });

/** The first known secret that appears in the text, as its position; undefined when none does. */
export const findKnownSecret = (text: string, secrets: readonly string[]): number | undefined => {
  for (const secret of secrets) {
    const at = text.indexOf(secret);
    if (at >= 0) return at;
  }
  return undefined;
};
