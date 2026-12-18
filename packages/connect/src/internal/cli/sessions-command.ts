import { realpathSync, statSync } from "node:fs";
import { parseArgs } from "node:util";
import { createConnectClient } from "../../client.js";
import { projectKeyOf, sessionKeyOf } from "../agents/memory-project.js";
import { resumeConsentPreview, resumeModelAllowed } from "../agents/resume-consent.js";
import { requestControl } from "../control/control-client.js";
import { registrationFor, type ProjectV1 } from "../persistence/project-store.js";

// Pin the registration seen by the owner. The daemon independently resolves
// the request again, so a replacement at the same path cannot take its place.
const resolveSessionProject = async (folder: string, exact = false) => {
  const { projects } = await requestControl("projects.read", "query", {}) as { projects: ProjectV1[] };
  const registration = registrationFor(projects, folder);
  if (registration && (!registration.projectId || exact && registration.folder !== folder)) throw new Error("Choose the exact registered project folder.");
  const key = sessionKeyOf(folder, registration);
  if (!key) throw new Error("Session reading is unavailable for this folder.");
  return { project: key, registration };
};

export const sessionProject = async (folder: string, exact = false): Promise<string> => (await resolveSessionProject(folder, exact)).project;

const usage = () => {
  console.error(`Usage: enclavis-connect sessions link --project <path> --agent <agent> --session <id> [--conversation <id>] --confirm
       enclavis-connect sessions read --project <path> --conversation <id> [--after <sequence>] [--agent <agent> --session <id>]
       enclavis-connect sessions preview-auto --project <path> --conversation <id> --agent <codex|claude-code> --session <OpenCode id> [--after 0] [--model <gpt-6.3-astra|gpt-6-luna>]
       enclavis-connect sessions preview-resume --project <path> --conversation <id> --agent <codex|claude-code> --session <destination UUID> [--after 0] [--model <gpt-6.3-astra|gpt-6-luna (codex only)>]
       enclavis-connect sessions unlink --project <path> --conversation <id> --confirm`);
  return 2;
};

const transportCodes = new Set(["ECONNREFUSED", "ENOENT", "ECONNRESET", "EPIPE", "ETIMEDOUT", "EACCES"]);
const isTransport = (error: unknown): boolean => {
  const e = error as { code?: unknown; cause?: { code?: unknown } } | null;
  const code = e?.code ?? e?.cause?.code;
  return typeof code === "string" && transportCodes.has(code);
};

export const runSessionsCommand = async (args: readonly string[]): Promise<number> => {
  let reading = false;
  const [verb] = args;
  const resume = verb === "preview-resume";
  const preview = verb === "preview-auto" || resume;
  if (verb !== "link" && verb !== "read" && verb !== "unlink" && !preview) return usage();
  let values;
  try {
    const parsed = parseArgs({ args: args.slice(1), tokens: true, options: {
      project: { type: "string" }, conversation: { type: "string" }, agent: { type: "string" },
      session: { type: "string" }, after: { type: "string" }, model: { type: "string" }, confirm: { type: "boolean", default: false },
    } });
    if (preview) {
      const names = parsed.tokens.flatMap(token => token.kind === "option" ? [token.name] : []);
      if (new Set(names).size !== names.length) return usage();
    }
    values = parsed.values;
  } catch { return usage(); }
  const { agent, session, conversation: conversationId, confirm } = values;
  if (!values.project?.trim() || (conversationId !== undefined && !conversationId.trim())) return usage();
  if (values.model !== undefined && !preview) return usage();
  const model = values.model ?? "gpt-6.3-astra";
  if (preview && !(resume ? resumeModelAllowed(agent, model) : model === "gpt-6.3-astra" || model === "gpt-6-luna")) return usage();
  if (preview) {
    if (confirm || (agent !== "codex" && agent !== "claude-code") || !session
      || (resume ? !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(session) : !/^ses_[\w-]+$/.test(session))
      || (values.after !== undefined && values.after !== "0")) return usage();
  } else if (verb !== "read" && (!confirm || values.after !== undefined)) return usage();
  if (verb !== "link" && !conversationId) return usage();
  if (verb === "link" || agent !== undefined || session !== undefined) {
    if (verb === "unlink" || !agent?.trim() || !session?.trim()) return usage();
  }
  const after = Number(values.after ?? 0);
  if (!/^\d+$/.test(values.after ?? "0") || !Number.isSafeInteger(after)) return usage();

  try {
    const folder = statSync(values.project, { throwIfNoEntry: false })?.isDirectory() ? realpathSync.native(values.project) : null;
    if (!folder || !projectKeyOf(folder)) { console.error("Choose a project folder other than your home folder or the root."); return 2; }
    const { project, registration } = await resolveSessionProject(folder);
    if (preview) {
      if (resume && !registration) throw new Error();
      // shared_sources has one member per agent. Pin the destination by ID and
      // verify the unique OpenCode source in the same validated history snapshot.
      const member = { agent: resume ? agent : "opencode", session };
      reading = true;
      const page = await requestControl("memory.change", "commit", { op: "shared_read", project, folder, conversationId,
        after: 0, member }) as { schema: string; conversationId: string; revision: number; events: { agent: string }[] };
      reading = false;
      if (page.conversationId !== conversationId || !Number.isSafeInteger(page.revision) || page.revision !== page.events.length
        || !page.events.some(event => event.agent === agent)) throw new Error();
      if (resume) {
        if (!registration || !conversationId || !session || (agent !== "codex" && agent !== "claude-code")
          || page.schema !== "SharedSessionV1" || !page.events.some(event => event.agent === "opencode")) throw new Error();
        const mapping = resumeConsentPreview({ agent, session, folder, projectId: registration.projectId }, project, conversationId,
          values.after === undefined ? page.revision : 0, model);
        if (!mapping) throw new Error();
        console.error(`Preview only. Saving this line as ~/.enclavis-resume.json (mode 0600) allows forwarding linked OpenCode questions and answers to ${model} on this ${agent} resume.`);
        console.log(mapping);
        return 0;
      }
      const origin = (await createConnectClient().status()).agent.modelOrigin;
      if (!/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || new URL(origin).origin !== origin) throw new Error();
      const mapping = JSON.stringify({ project: folder, sessionID: session, conversationId,
        auto: { agent, after: values.after === undefined ? page.revision : 0, model: `enclavis-connect/${model}`, baseURL: `${origin}/v1` } });
      if (Buffer.byteLength(mapping) >= 4096) throw new Error();
      console.error(`Preview only. Installing this mapping allows ${model} to receive linked questions and answers.`);
      console.log(mapping);
      return 0;
    }
    const input = verb === "link" ? { op: "shared_link", project, agent, session, ...(conversationId ? { conversationId } : {}) }
      : verb === "read" ? { op: "shared_read", project, conversationId, after, ...(agent ? { member: { agent, session } } : {}) }
      : { op: "shared_unlink", project, conversationId };
    reading = verb === "read";
    const result = await requestControl("memory.change", "commit", { ...input, folder }, undefined, undefined, confirm);
    reading = false;
    console.log(JSON.stringify(result));
    return 0;
  } catch (error) {
    if (reading && process.env.ENCLAVIS_RESUME_DIAG === "1" && isTransport(error)) console.error("Resume diagnostic: transport");
    console.error(String(error).includes("connect_window_required") ? "This action requires the Connect window." : "Shared session unavailable.");
    return 1;
  }
};
