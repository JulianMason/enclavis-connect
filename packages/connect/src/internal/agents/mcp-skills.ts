import { createHash } from "node:crypto";
import type { Catalogue } from "../../catalogue/index.js";
import { TOOL_API, TOOL_APPS } from "./tool-apps-guidance.js";
import type { ToolSurface } from "./connect-notice.js";

/** The named guidance the skills tool gives, in the words of the surface the harness sees. */
const ownToolsInside = "Here Connect's own tools named below, such as propose_tool, save_tool, tool_files and skills, run inside execute as catalogue.tool({ name, input }).";
const guidance = {
  full: {
    catalogue: "Use search to find a tool's path, describe it when you need its input shape, then invoke it by path, or use call for several at once. For work with many steps or many calls, write one execute program. A path that is gone comes back with the closest paths. When a call pauses for approval, call resume with its requestId; requests lists the ones still open. A failure says retryable true or false and carries a reference; when it says not to retry, do not send the same call again.",
    composition: "Use execute for work with many steps or many tool calls. One program makes as many calls as the work needs, side by side with Promise.all, until its time runs out. It calls only catalogue.search, catalogue.describe, catalogue.invoke, catalogue.credentials, catalogue.fetch, catalogue.propose and catalogue.proposeSchedule. To keep a program as a tool, send it to propose_tool; the person decides if it goes live. To run a tool on a timetable, send it to propose_schedule. Child calls retain the attached Toolkit and durable parent/ordinal identity; an approval pauses before dispatch.",
    tool_apps: TOOL_APPS,
    tool_api: TOOL_API,
  },
  code: {
    catalogue: "Use search to find a tool's path and describe it when you need its input shape. Do all tool work in one execute program: catalogue.invoke({ path, input }) calls a tool, side by side with Promise.all for several. A path that is gone comes back with the closest paths. When a call pauses for approval, the program waits for the person; after execute with wait: false, a later program waits with catalogue.tool({ name: \"resume\", input: { requestId } }), and catalogue.tool({ name: \"requests\", input: {} }) lists the ones still open. A failure says retryable true or false and carries a reference; when it says not to retry, do not send the same call again.",
    composition: "Do all tool work in execute. One program makes as many calls as the work needs, side by side with Promise.all, until its time runs out. It calls catalogue.search, catalogue.describe, catalogue.invoke, catalogue.credentials, catalogue.fetch, catalogue.propose, catalogue.proposeSchedule and catalogue.tool({ name, input }) for Connect's own tools. To keep a program as a tool, use catalogue.propose; the person decides if it goes live. To run a tool on a timetable, use catalogue.proposeSchedule. Child calls retain the attached Toolkit and durable parent/ordinal identity; an approval pauses before dispatch.",
    tool_apps: `${ownToolsInside} ${TOOL_APPS}`,
    tool_api: `${ownToolsInside} ${TOOL_API}`,
  },
} as const satisfies Record<ToolSurface, Record<string, string>>;

/**
 * Connect's own skills, those of the built tools this harness may call, then the person's live
 * library skills, named by their skill id; a skill's text only when named or `withText`.
 */
export const connectSkills = async (catalogue: Catalogue, attachmentId: string, surface: ToolSurface, name?: string, withText = false): Promise<readonly { readonly name: string; readonly tool?: string; readonly guidance?: string; readonly description?: string; readonly files?: readonly string[] }[]> => {
  const words = guidance[surface];
  const own = [
    { name: "catalogue", guidance: words.catalogue },
    { name: "artifacts", guidance: `Use artifact_create, artifact_show, artifact_update, and artifact_delete for durable local artifacts${surface === "code" ? ", as catalogue.tool({ name, input }) inside execute" : ""}. Updates create immutable lineage versions; deletion tombstones the current version.` },
    { name: "composition", guidance: words.composition },
    { name: "tool_apps", guidance: words.tool_apps },
    { name: "tool_api", guidance: words.tool_api },
  ].filter((skill) => catalogue.availableHere?.("skill", skill.name) ?? true);
  return [
    ...own,
    ...await catalogue.toolSkills?.(attachmentId, name, withText) ?? [],
    ...(await catalogue.librarySkills?.() ?? []).map((skill) => ({
      name: skill.skillId,
      description: skill.description,
      files: skill.files.map((file) => file.path),
      ...(withText || name === skill.skillId ? { guidance: skill.files.find((file) => file.path === "SKILL.md")?.text ?? "" } : {}),
    })),
  ];
};

/*
 * The same skills served as the MCP skills extension has them
 * (io.modelcontextprotocol/skills, SEP-2640): each one SKILL.md at
 * skill://connect/<name>/SKILL.md, or skill://built-tools/<tool>/<name>/SKILL.md
 * for a built tool's, with frontmatter made here so a host can check it
 * against the listing. Only what this harness may call is served.
 */
const described: Readonly<Record<string, string>> = {
  catalogue: "How to find, describe and call the tools Enclavis Connect gives you.",
  artifacts: "How to keep durable local artifacts in Enclavis Connect.",
  composition: "How to do work of many steps or many tool calls in one Enclavis Connect execute program.",
  tool_apps: "How a built tool keeps its own data and shows its own screen, with a worked example.",
  tool_api: "What a built tool's program can call in Enclavis Connect.",
};
const maximumSkillBytes = 16 * 1024 * 1024;
/** A name the Agent Skills rules allow: lower case letters, digits and single hyphens, at most 64. */
const skillName = (value: string): string => value.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+/, "").slice(0, 64).replace(/-+$/, "");
const frontmatterOf = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;

export interface ServedSkillV1 {
  readonly uri: string;
  readonly frontmatter: { readonly name: string; readonly description: string };
  readonly resources: readonly { readonly uri: string; readonly digest: string; readonly size: number }[];
  readonly text: string;
  /** A library skill's bundled files by address, read by resources/read; never listed. */
  readonly bundled?: Readonly<Record<string, string>>;
}

export const servedSkills = async (catalogue: Catalogue, attachmentId: string, surface: ToolSurface): Promise<readonly ServedSkillV1[]> => {
  const seen = new Set<string>();
  // Library skills keep the person's SKILL.md as it is, at skill://<skill id>/SKILL.md, with each bundled file beside it.
  const library = (await catalogue.librarySkills?.() ?? []).flatMap((skill): ServedSkillV1[] => {
    const main = skill.files.find((file) => file.path === "SKILL.md");
    if (main === undefined || main.size > maximumSkillBytes) return [];
    const at = (path: string): string => `skill://${skill.skillId}/${path}`;
    return [{
      uri: at("SKILL.md"),
      frontmatter: { name: skill.name, description: skill.description },
      resources: skill.files.map((file) => ({ uri: at(file.path), digest: `sha256:${file.sha256}`, size: file.size })),
      text: main.text,
      bundled: Object.fromEntries(skill.files.map((file) => [at(file.path), file.text])),
    }];
  });
  return [...(await connectSkills(catalogue, attachmentId, surface, undefined, true)).filter((skill) => skill.files === undefined).flatMap((skill) => {
    const own = skill.tool === undefined;
    const name = skillName(own ? skill.name : skill.name.slice(skill.tool!.length + 1));
    const uri = `skill://${own ? "connect" : `built-tools/${skill.tool}`}/${name}/SKILL.md`;
    if (name === "" || seen.has(uri)) return [];
    seen.add(uri);
    // A tool's own frontmatter gives way to this one; its description is kept when it has one.
    const given = skill.guidance ?? "";
    const head = frontmatterOf.exec(given);
    const body = head === null ? given : given.slice(head[0].length);
    const firstLine = body.split("\n").map((line) => line.replace(/^#+\s*/, "").trim()).find((line) => line !== "");
    const description = (described[skill.name] ?? /^description:\s*["']?(.+?)["']?\s*$/m.exec(head?.[1] ?? "")?.[1] ?? (firstLine === undefined ? undefined : `${skill.tool} tool: ${firstLine}`) ?? `How to use the ${skill.tool} tool.`).slice(0, 1024);
    const text = `---\nname: ${JSON.stringify(name)}\ndescription: ${JSON.stringify(description)}\n---\n\n${body.trim()}\n`;
    const size = Buffer.byteLength(text);
    if (size > maximumSkillBytes) return [];
    return [{ uri, frontmatter: { name, description }, resources: [{ uri, digest: `sha256:${createHash("sha256").update(text).digest("hex")}`, size }], text }];
  }), ...library];
};
