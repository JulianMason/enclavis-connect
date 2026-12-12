import { chmodSync, lstatSync, mkdirSync, readdirSync, readFileSync, renameSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { Catalogue } from "../../catalogue/index.js";
import type { AvailableResourceDescriptionV1, ResourceSummaryV1 } from "../../contracts/types.js";
import { digest } from "../../catalogue/local-owner-parts.js";
import { folderFiles, toolFileNames, toolsFolderOf, toolsRoot } from "../../catalogue/tools-folder.js";
import { isPortableSegment } from "../bounded-files.js";
import { liveAttachments } from "../persistence/attachment-store.js";
import { connectPaused } from "../persistence/connect-hold-store.js";
import { enclavisChatAgentId } from "./enclavis-chat-caller.js";
import { connectSkills } from "./mcp-skills.js";

/** Every tool this attachment may call now, as search shows it. */
const toolsFor = async (catalogue: Catalogue, attachmentId: string): Promise<{ readonly items: readonly ResourceSummaryV1[]; readonly revision: number } | undefined> => {
  const items: ResourceSummaryV1[] = [];
  let cursor: string | undefined;
  let revision: number | undefined;
  for (let pages = 0; pages < 200; pages += 1) {
    const page = await catalogue.search({ attachmentId, resourceKind: "tool", ...(cursor === undefined ? {} : { cursor }) });
    if (page.status === "catalogue_changed" || (revision !== undefined && page.authorityRevision !== revision)) return undefined;
    revision = page.authorityRevision;
    items.push(...page.items);
    if (page.nextCursor === null) return { items, revision };
    cursor = page.nextCursor;
  }
  return undefined;
};

/** Each path under the root, checked again before any write or delete, so nothing outside it is touched. */
const inside = (root: string, path: string): string => {
  const rest = relative(root, path);
  if (rest === "" || rest.startsWith("..") || rest.split(sep).some((segment) => !isPortableSegment(segment))) throw new Error("tools folder path left its root");
  return path;
};
const filesUnder = (folder: string): string[] => {
  let names: string[];
  try { names = readdirSync(folder); } catch { return []; }
  return names.flatMap((name) => { const path = join(folder, name); return lstatSync(path).isDirectory() ? [...filesUnder(path), path] : [path]; });
};
/** Removes each file and empty folder under `folder` that `keep` does not hold. */
const prune = (root: string, folder: string, keep: ReadonlySet<string>): void => {
  for (const path of filesUnder(folder)) {
    if (keep.has(path)) continue;
    if (lstatSync(path).isDirectory()) { try { rmdirSync(inside(root, path)); } catch { /* still holds a kept file */ } } else unlinkSync(inside(root, path));
  }
};
const written = (path: string): string | undefined => { try { return readFileSync(path, "utf8"); } catch { return undefined; } };

/**
 * Writes each live harness's tools folder and removes what it may no longer call. Only bytes that
 * changed are written; a folder is made again only when its tools or skills changed.
 */
// ponytail: polled on the clock, since scope and trust changes do not move the catalogue revision; a change notifier would make it instant.
export const createToolsFolderSync = (database: DatabaseSync, catalogue: Catalogue): (() => Promise<void>) => {
  const seen = new Map<string, string>();
  return async () => {
    // Paused, every call is refused with its own sentence, so the folders stay as they are until the owner turns Connect back on.
    if (connectPaused(database)) return;
    const root = toolsRoot();
    const live = liveAttachments(database).filter((row) => row.agentId !== enclavisChatAgentId && (row.lifecycleState === "attached" || row.lifecycleState === "staging"));
    const kept = new Set<string>();
    for (const { attachmentId } of live) {
      const folder = toolsFolderOf(attachmentId);
      kept.add(folder);
      const tools = await toolsFor(catalogue, attachmentId);
      if (tools === undefined) continue;
      const skills = (await connectSkills(catalogue, attachmentId, "code")).map((skill) => ({ name: skill.name, about: skill.description ?? skill.guidance ?? "" }));
      const fingerprint = digest(JSON.stringify([tools.revision, tools.items.map((item) => [item.address, item.label, item.sourceLabel ?? ""]), skills]));
      if (seen.get(attachmentId) === fingerprint && written(join(folder, "README.md")) !== undefined) continue;
      const described: { file: ReturnType<typeof toolFileNames>[number]; described: AvailableResourceDescriptionV1 }[] = [];
      for (const file of toolFileNames(tools.items)) {
        const description = await catalogue.describe(file.item.address, tools.revision, attachmentId);
        if (description.status === "available") described.push({ file, described: description });
      }
      // A tool that could not be described now is left out, and the folder is made again on the next turn.
      const complete = described.length === tools.items.length;
      const files = folderFiles(described, skills);
      const keep = new Set<string>();
      for (const [name, text] of files) {
        const path = inside(root, join(folder, ...name.split("/")));
        keep.add(path);
        for (let parent = dirname(path); parent !== folder && !keep.has(parent); parent = dirname(parent)) keep.add(parent);
        if (written(path) === text) continue;
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const next = `${path}.next`;
        try { unlinkSync(inside(root, next)); } catch { /* none left from before */ }
        writeFileSync(inside(root, next), text, { mode: 0o444 });
        chmodSync(next, 0o444);
        renameSync(next, path);
      }
      prune(root, folder, keep);
      if (complete) seen.set(attachmentId, fingerprint); else seen.delete(attachmentId);
    }
    // A detached harness's folder goes with it.
    for (const folder of filesUnder(root).filter((path) => dirname(path) === root)) if (!kept.has(folder)) { prune(root, folder, new Set()); try { rmdirSync(inside(root, folder)); } catch { /* not empty yet */ } }
    for (const attachmentId of [...seen.keys()]) if (!kept.has(toolsFolderOf(attachmentId))) seen.delete(attachmentId);
  };
};
