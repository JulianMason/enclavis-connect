import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, type BigIntStats } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { registeredMemoryFolder, sessionKeyOf, sessionScope } from "./memory-project.js";
import type { ResumeBinding } from "./resume-binding.js";

const defaultModel = "gpt-6.3-astra";
const source = "opencode";
const limit = 4096;

export type ResumeModel = typeof defaultModel | "gpt-6-luna";
// Exact allowlist. Astra stays the default for both agents; Luna is scoped to Codex destinations only.
export const resumeModelAllowed = (agent: string | undefined, model: unknown): model is ResumeModel =>
  model === defaultModel || (model === "gpt-6-luna" && agent === "codex");

type ResumeConsent = {
  project: string; conversationId: string; source: typeof source; after: number; model: ResumeModel; fingerprint: string;
};

// One canonical owner document. The registration can contain the launch folder,
// but the permission is for that exact folder and destination only.
export function resumeConsentPreview({ agent, session, folder, projectId }: ResumeBinding, project: string, conversationId: string, after: number, model: string = defaultModel): string | undefined {
  const root = registeredMemoryFolder(sessionScope(project) ?? "");
  if (!root || !resumeModelAllowed(agent, model) || !projectId || projectId.includes(":") || (agent !== "claude-code" && agent !== "codex")
    || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session) || !/^[a-f0-9]{32}$/.test(conversationId)
    || !Number.isSafeInteger(after) || after < 0 || sessionKeyOf(folder, { projectId, folder: root, name: "" }) !== project) return;
  const text = JSON.stringify({ project, projectId, folder, agent, session, conversationId, source, after, model, forwardToModel: true });
  return Buffer.byteLength(text) < limit ? text : undefined;
}

// Replacing the file, even with identical JSON, starts a different permission.
const identity = (file: BigIntStats) => [file.dev, file.ino, file.uid, file.mode, file.nlink, file.birthtimeNs, file.ctimeNs, file.mtimeNs, file.size].join(":");

export function resumeConsent(binding: ResumeBinding): ResumeConsent | undefined {
  try {
    const home = homedir();
    const owner = process.getuid?.();
    const directory = lstatSync(home);
    if (!directory.isDirectory() || directory.uid !== owner || (directory.mode & 0o022)) return;
    const path = join(home, ".enclavis-resume.json");
    const file = lstatSync(path, { bigint: true });
    if (!file.isFile() || Number(file.uid) !== owner || file.nlink !== 1n || (file.mode & 0o7777n) !== 0o600n
      || file.size < 1n || file.size > BigInt(limit) || realpathSync.native(path) !== path) return;
    const pin = identity(file);
    const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      if (identity(fstatSync(fd, { bigint: true })) !== pin) return;
      const bytes = Buffer.alloc(Number(file.size));
      if (readSync(fd, bytes, 0, bytes.length, 0) !== bytes.length) return;
      const text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      const { project, conversationId, after, model }: Record<string, unknown> = JSON.parse(text);
      // Compare the entire preview, not just parsed fields. Duplicate keys, extra
      // destinations and an omitted or false forwarding choice cannot grant access.
      if (typeof project !== "string" || typeof conversationId !== "string" || typeof after !== "number"
        || typeof model !== "string" || !resumeModelAllowed(binding.agent, model)
        || text.trim() !== resumeConsentPreview(binding, project, conversationId, after, model)) return;
      if (identity(fstatSync(fd, { bigint: true })) !== pin || realpathSync.native(path) !== path
        || identity(lstatSync(path, { bigint: true })) !== pin) return;
      const fingerprint = createHash("sha256").update(`${path}\0${pin}\0`).update(bytes).digest("hex");
      return { project, conversationId, source, after, model, fingerprint };
    } finally { closeSync(fd); }
  } catch { return; }
}
