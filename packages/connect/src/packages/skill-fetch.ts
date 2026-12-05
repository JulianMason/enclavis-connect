import { createHash } from "node:crypto";
import { load } from "js-yaml";
import { BoundedFileRefusal, portableRelativePath, treeLimits } from "../internal/bounded-files.js";
import { OutboundTransportError, sendOutbound } from "../internal/upstream/http-request.js";
import { skillFrontmatter } from "./skill-normalizer.js";

/*
 * Reads Agent Skills from a GitHub repository or a web address. Agent Skills format:
 * agentskills.io/specification. Web discovery: the Agent Skills Discovery RFC v0.2.0
 * (github.com/cloudflare/agent-skills-discovery-rfc), index at /.well-known/agent-skills/index.json,
 * with the v0.1.0 index at /.well-known/skills/index.json. Fetched files are text and are
 * only stored; nothing here runs them.
 */

/** A reason in plain words the person can act on. */
export class SkillSourceRefusal extends Error {}

export interface SkillSourceV1 { readonly kind: "github" | "address"; readonly locator: string; readonly path?: string; readonly ref?: string }
export interface FoundSkillV1 { readonly name: string; readonly description: string; readonly sourcePath: string; readonly fileCount: number; readonly size: number; readonly problem?: string }
export interface FetchedFileV1 { readonly path: string; readonly bytes: Buffer }
export interface FetchedSkillV1 { readonly name: string; readonly description: string; readonly license: string; readonly sourcePath: string; readonly pin: string; readonly files: readonly FetchedFileV1[]; readonly leftOut: readonly string[] }
export interface SourceReadV1 { readonly pin: string; readonly found: readonly FoundSkillV1[]; readonly fetched: readonly FetchedSkillV1[] }

const sha = (kind: "sha1" | "sha256", bytes: Uint8Array | string): string => createHash(kind).update(bytes).digest("hex");
const decoder = new TextDecoder("utf-8", { fatal: true });
export const isText = (bytes: Buffer): boolean => { try { decoder.decode(bytes); return !bytes.includes(0); } catch { return false; } };
const maximumFrontmatterBytes = 64 * 1024;
const discovery020 = "https://schemas.agentskills.io/discovery/0.2.0/schema.json";

/** Checks SKILL.md against the Agent Skills format; throws a plain reason. */
export const checkSkillText = (text: string, folderName: string): { readonly name: string; readonly description: string; readonly license: string } => {
  const end = text.indexOf("\n---", 3);
  if (!text.startsWith("---") || end < 0) throw new SkillSourceRefusal("SKILL.md has no frontmatter. It starts with --- then name and description, then ---.");
  if (Buffer.byteLength(text.slice(0, end)) > maximumFrontmatterBytes) throw new SkillSourceRefusal("The frontmatter of SKILL.md is over 64 KB.");
  let named: { name: string; description: string };
  try { named = skillFrontmatter(text, folderName); } catch (error) { throw new SkillSourceRefusal(`SKILL.md does not follow the Agent Skills format: ${error instanceof Error ? error.message : "unreadable frontmatter"}.`); }
  // SAFETY: skillFrontmatter proved this block is a YAML mapping; each optional field is checked below.
  const fields = load(/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)![1]!) as Record<string, unknown>;
  if (fields.compatibility !== undefined && (typeof fields.compatibility !== "string" || fields.compatibility.length > 500)) throw new SkillSourceRefusal("The compatibility field of SKILL.md must be text of at most 500 characters.");
  if (fields.metadata !== undefined && (fields.metadata === null || typeof fields.metadata !== "object" || Array.isArray(fields.metadata) || Object.values(fields.metadata).some((value) => typeof value !== "string"))) throw new SkillSourceRefusal("The metadata field of SKILL.md must map names to text.");
  if (fields.license !== undefined && (typeof fields.license !== "string" || fields.license.length > 256)) throw new SkillSourceRefusal("The license field of SKILL.md must be short text.");
  return { ...named, license: typeof fields.license === "string" && fields.license.trim() !== "" ? fields.license.trim() : "unknown" };
};

const get = async (url: string, accept: string, maximumBytes: number, headers: Record<string, string> = {}): Promise<{ status: number; body: string }> => {
  try {
    return await sendOutbound({ url, method: "GET", headers: { accept, "user-agent": "enclavis-connect", ...headers }, timeoutMs: 15_000, overallTimeoutMs: 60_000, maximumBytes, requireCheckedAddress: "when_direct" });
  } catch (error) {
    if (!(error instanceof OutboundTransportError)) throw error;
    const host = new URL(url).host;
    if (error.message.includes("larger than")) throw new SkillSourceRefusal(`${host} sent more than Connect takes for one file or list, so nothing was installed.`);
    if (error.message.includes("not valid text")) throw new SkillSourceRefusal(`${host} sent something that is not text. Connect stores text files only.`);
    if (error.refusal === "address_not_public") throw new SkillSourceRefusal(`${host} is not on the public internet.`);
    throw new SkillSourceRefusal(`Connect could not reach ${host}. Check the address and the network, then try again.`);
  }
};

/** One digest over a skill's paths and contents: the same files give the same digest from any source. */
export const filesDigest = (files: readonly { readonly path: string; readonly bytes: Buffer }[]): string =>
  sha("sha256", JSON.stringify([...files].sort((left, right) => left.path < right.path ? -1 : 1).map((file) => [file.path, sha("sha256", file.bytes)])));
const sizeProblem = (sizes: readonly number[]): string | undefined =>
  sizes.length > treeLimits.maximumFiles ? `It has more than ${treeLimits.maximumFiles} files.`
    : sizes.some((size) => size > treeLimits.maximumFileBytes) ? `A file is over ${treeLimits.maximumFileBytes / 1024 / 1024} MB.`
      : sizes.reduce((sum, size) => sum + size, 0) > treeLimits.maximumTotalBytes ? `It is over ${treeLimits.maximumTotalBytes / 1024 / 1024} MB in all.` : undefined;
const portable = (path: string): string | undefined => { try { return portableRelativePath(path); } catch (error) { if (error instanceof BoundedFileRefusal) return undefined; throw error; } };
const settle = (skill: { name: string; files: FetchedFileV1[] }, folderName: string, sourcePath: string, pin: string): FetchedSkillV1 => {
  const skillFile = skill.files.find((file) => file.path === "SKILL.md");
  if (skillFile === undefined || !isText(skillFile.bytes)) throw new SkillSourceRefusal(`${skill.name}: SKILL.md is missing or is not text.`);
  const checked = checkSkillText(skillFile.bytes.toString("utf8"), folderName);
  return { ...checked, sourcePath, pin: pin === "" ? filesDigest(skill.files) : pin, files: skill.files.filter((file) => isText(file.bytes)), leftOut: skill.files.filter((file) => !isText(file.bytes)).map((file) => file.path) };
};

/* GitHub: the REST API on api.github.com. The pin is the commit; each file is checked against its git object id. */
type TreeEntry = { path: string; mode: string; type: string; sha: string; size?: number };
const githubRepository = (locator: string): [string, string] => {
  const match = /^([A-Za-z0-9](?:[A-Za-z0-9-]{0,38}))\/([A-Za-z0-9._-]{1,100})$/.exec(locator);
  if (match === null || match[2] === "." || match[2] === "..") throw new SkillSourceRefusal("Name the repository as owner/name, for example anthropics/skills.");
  return [match[1]!, match[2]!.replace(/\.git$/, "")];
};
/* One commit of a repository: the pin, the entries under the folder asked for, and a reader that checks each file against its git object id. */
const githubTree = async (source: Pick<SkillSourceV1, "locator" | "path" | "ref">, token: string | undefined) => {
  const [owner, repo] = githubRepository(source.locator);
  const ref = source.ref ?? "HEAD";
  if (!/^[A-Za-z0-9._/-]{1,256}$/.test(ref) || ref.split("/").some((part) => part === "" || part === "..")) throw new SkillSourceRefusal("That branch, tag or commit name is not valid.");
  const root = (source.path ?? "").replace(/^\/+|\/+$/g, "");
  if (root !== "" && portable(root) === undefined) throw new SkillSourceRefusal("That folder path is not valid.");
  const call = async (path: string, accept: string, maximumBytes: number): Promise<string> => {
    const answer = await get(`https://api.github.com/repos/${owner}/${repo}${path}`, accept, maximumBytes, { "x-github-api-version": "2022-11-28", ...(token === undefined ? {} : { authorization: `Bearer ${token}` }) });
    if (answer.status === 404) throw new SkillSourceRefusal(token === undefined ? "GitHub has no such repository, branch or file. A private repository needs a GitHub connection." : "GitHub has no such repository, branch or file that this connection can read.");
    if (answer.status === 401 || answer.status === 403 || answer.status === 429) throw new SkillSourceRefusal("GitHub refused the request. The connection may need to sign in again, or GitHub's hourly limit is used up.");
    if (answer.status !== 200) throw new SkillSourceRefusal(`GitHub answered with an error (${answer.status}). Try again later.`);
    return answer.body;
  };
  const pin = (await call(`/commits/${ref}`, "application/vnd.github.sha", 256)).trim();
  if (!/^[0-9a-f]{40}$/.test(pin)) throw new SkillSourceRefusal("GitHub did not answer with a commit.");
  const tree = JSON.parse(await call(`/git/trees/${pin}?recursive=1`, "application/vnd.github+json", 16 << 20)) as { tree?: TreeEntry[]; truncated?: boolean };
  if (tree.truncated === true) throw new SkillSourceRefusal("This repository is too large for GitHub to list at once. Add it again with the folder that holds the skills.");
  const inside = (path: string, folder: string): boolean => folder === "" || path.startsWith(`${folder}/`);
  const entries = (tree.tree ?? []).filter((entry) => typeof entry.path === "string" && (root === "" || entry.path === root || inside(entry.path, root)));
  const blob = async (entry: TreeEntry): Promise<Buffer> => {
    const answer = JSON.parse(await call(`/git/blobs/${entry.sha}`, "application/vnd.github+json", treeLimits.maximumFileBytes * 2)) as { content?: string; encoding?: string };
    const bytes = answer.encoding === "base64" && typeof answer.content === "string" ? Buffer.from(answer.content, "base64") : Buffer.alloc(0);
    if (sha("sha1", Buffer.concat([Buffer.from(`blob ${bytes.length}\0`), bytes])) !== entry.sha) throw new SkillSourceRefusal(`A file from GitHub did not match its checksum (${entry.path}), so nothing was installed.`);
    return bytes;
  };
  return { repo, pin, root, entries, blob, inside };
};

/** Every file of one folder of a repository at one commit, with paths inside the folder; the pin is the commit. */
export const readGithubFolder = async (source: Pick<SkillSourceV1, "locator" | "path" | "ref">, token?: string): Promise<{ readonly pin: string; readonly files: readonly FetchedFileV1[] }> => {
  const { pin, root, entries, blob } = await githubTree(source, token);
  const own = entries.filter((entry) => entry.type !== "tree");
  if (own.length === 0) throw new SkillSourceRefusal("That folder has no files at this commit.");
  if (own.some((entry) => entry.mode === "120000" || entry.type !== "blob")) throw new SkillSourceRefusal("The folder has a link to another file or holds another repository, which Connect does not take.");
  const relative = own.map((entry) => ({ entry, path: root === "" ? entry.path : entry.path.slice(root.length + 1) }));
  const problem = relative.some((file) => portable(file.path) === undefined) ? "A file name in the folder is not safe to store." : sizeProblem(own.map((entry) => entry.size ?? 0));
  if (problem !== undefined) throw new SkillSourceRefusal(problem);
  const files: FetchedFileV1[] = [];
  for (const file of relative) files.push({ path: file.path, bytes: await blob(file.entry) });
  return { pin, files };
};

const readGithub = async (source: SkillSourceV1, wanted: ReadonlySet<string>, token: string | undefined): Promise<SourceReadV1> => {
  const { repo, pin, entries, blob, inside } = await githubTree(source, token);
  const folders = entries.filter((entry) => entry.type === "blob" && (entry.path === "SKILL.md" || entry.path.endsWith("/SKILL.md"))).map((entry) => entry.path.slice(0, -"SKILL.md".length).replace(/\/$/, ""));
  const found: FoundSkillV1[] = [];
  const fetched: FetchedSkillV1[] = [];
  for (const folder of folders) {
    const name = folder === "" ? repo.toLowerCase() : folder.split("/").pop()!;
    const own = entries.filter((entry) => inside(entry.path, folder) && entry.type !== "tree" && !folders.some((other) => other !== folder && inside(other, folder) && inside(entry.path, other)));
    const relative = own.map((entry) => ({ entry, path: folder === "" ? entry.path : entry.path.slice(folder.length + 1) }));
    const problem = own.some((entry) => entry.mode === "120000") ? "It has a link to another file, which Connect does not install."
      : own.some((entry) => entry.type !== "blob") ? "It holds another repository, which Connect does not install."
        : relative.some((file) => portable(file.path) === undefined) ? "A file name in it is not safe to store."
          : sizeProblem(own.map((entry) => entry.size ?? 0));
    let description = "";
    try {
      const skillText = (await blob(entries.find((entry) => entry.path === (folder === "" ? "SKILL.md" : `${folder}/SKILL.md`))!)).toString("utf8");
      description = checkSkillText(skillText, name).description;
    } catch (error) {
      if (!(error instanceof SkillSourceRefusal)) throw error;
      found.push({ name, description, sourcePath: folder, fileCount: own.length, size: own.reduce((sum, entry) => sum + (entry.size ?? 0), 0), problem: problem ?? error.message });
      continue;
    }
    found.push({ name, description, sourcePath: folder, fileCount: own.length, size: own.reduce((sum, entry) => sum + (entry.size ?? 0), 0), ...(problem === undefined ? {} : { problem }) });
    if (problem !== undefined || !wanted.has(name)) continue;
    const files: FetchedFileV1[] = [];
    for (const file of relative) files.push({ path: file.path, bytes: await blob(file.entry) });
    fetched.push(settle({ name, files }, name, folder, pin));
  }
  return { pin, found, fetched };
};

/* A web address: one SKILL.md, or a site's well-known skills index. The pin is the content digest. */
const readAddress = async (source: SkillSourceV1, wanted: ReadonlySet<string>): Promise<SourceReadV1> => {
  let address: URL;
  try { address = new URL(source.locator); } catch { throw new SkillSourceRefusal("That is not a web address."); }
  if (address.protocol !== "https:" || address.username !== "" || address.password !== "") throw new SkillSourceRefusal("Use an https address with no name or password in it.");
  address.hash = "";
  const text = async (url: URL, maximumBytes: number, accept = "text/markdown, text/plain;q=0.9, */*;q=0.1"): Promise<string | undefined> => {
    if (url.origin !== address.origin) throw new SkillSourceRefusal(`The index points outside ${address.host}, which Connect does not follow.`);
    const answer = await get(url.href, accept, maximumBytes);
    if (answer.status === 404) return undefined;
    if (answer.status !== 200) throw new SkillSourceRefusal(`${address.host} answered with an error (${answer.status}).`);
    return answer.body;
  };
  if (address.pathname.endsWith("/SKILL.md")) {
    const body = await text(address, treeLimits.maximumFileBytes);
    if (body === undefined) throw new SkillSourceRefusal("Nothing was found at that address.");
    const folderName = address.pathname.split("/").slice(-2)[0] ?? "";
    const pin = sha("sha256", body);
    const skill = settle({ name: folderName, files: [{ path: "SKILL.md", bytes: Buffer.from(body) }] }, folderName, address.href, pin);
    return { pin, found: [{ name: skill.name, description: skill.description, sourcePath: address.href, fileCount: 1, size: Buffer.byteLength(body) }], fetched: wanted.has(skill.name) ? [skill] : [] };
  }
  const indexAt = address.pathname.endsWith("/index.json") ? [address] : [new URL("/.well-known/agent-skills/index.json", address), new URL("/.well-known/skills/index.json", address)];
  let index: { $schema?: unknown; skills?: unknown } | undefined;
  let indexUrl = indexAt[0]!;
  for (const url of indexAt) {
    const body = await text(url, 1 << 20, "application/json");
    if (body === undefined) continue;
    try { index = JSON.parse(body) as typeof index; } catch { throw new SkillSourceRefusal("The skills index is not valid JSON."); }
    indexUrl = url;
    break;
  }
  if (index === undefined || index === null || !Array.isArray(index.skills)) throw new SkillSourceRefusal(`${address.host} has no skills index Connect can read.`);
  if (index.$schema !== undefined && index.$schema !== discovery020) throw new SkillSourceRefusal("The skills index uses a format version Connect does not know.");
  const pin = sha("sha256", JSON.stringify(index));
  const found: FoundSkillV1[] = [];
  const fetched: FetchedSkillV1[] = [];
  for (const raw of index.skills as Array<Record<string, unknown>>) {
    const name = typeof raw?.name === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(raw.name) && raw.name.length <= 64 ? raw.name : undefined;
    if (name === undefined) continue;
    const description = typeof raw.description === "string" ? raw.description.slice(0, 1024) : "";
    try {
      if (index.$schema === discovery020) {
        if (raw.type !== "skill-md") { found.push({ name, description, sourcePath: String(raw.url ?? ""), fileCount: 0, size: 0, problem: "Packed archives are not supported yet." }); continue; }
        const url = URL.canParse(String(raw.url), indexUrl) ? new URL(String(raw.url), indexUrl) : undefined;
        if (url === undefined || url.origin !== address.origin) throw new SkillSourceRefusal(`Its address is not on ${address.host}, which Connect does not follow.`);
        const digest = typeof raw.digest === "string" ? /^sha256:([0-9a-f]{64})$/.exec(raw.digest)?.[1] : undefined;
        if (digest === undefined) throw new SkillSourceRefusal("The index gives no sha256 checksum for it.");
        found.push({ name, description, sourcePath: url.href, fileCount: 1, size: 0 });
        if (!wanted.has(name)) continue;
        const body = await text(url, treeLimits.maximumFileBytes);
        if (body === undefined) throw new SkillSourceRefusal("Its SKILL.md is missing.");
        if (sha("sha256", body) !== digest) throw new SkillSourceRefusal(`${name}: SKILL.md did not match the checksum its index gives, so nothing was installed.`);
        fetched.push(settle({ name, files: [{ path: "SKILL.md", bytes: Buffer.from(body) }] }, name, url.href, digest));
        continue;
      }
      const paths = Array.isArray(raw.files) ? raw.files.filter((path): path is string => typeof path === "string") : [];
      const folder = new URL(`${name}/`, indexUrl);
      const problem = !paths.includes("SKILL.md") ? "The index lists no SKILL.md for it." : paths.some((path) => portable(path) === undefined) ? "A file name in it is not safe to store." : paths.length > treeLimits.maximumFiles ? `It has more than ${treeLimits.maximumFiles} files.` : undefined;
      found.push({ name, description, sourcePath: folder.href, fileCount: paths.length, size: 0, ...(problem === undefined ? {} : { problem }) });
      if (problem !== undefined || !wanted.has(name)) continue;
      const files: FetchedFileV1[] = [];
      for (const path of paths) {
        const body = await text(new URL(path, folder), treeLimits.maximumFileBytes);
        if (body === undefined) throw new SkillSourceRefusal(`${name}: ${path} is missing.`);
        files.push({ path, bytes: Buffer.from(body) });
      }
      const problemSize = sizeProblem(files.map((file) => file.bytes.byteLength));
      if (problemSize !== undefined) throw new SkillSourceRefusal(`${name}: ${problemSize}`);
      fetched.push(settle({ name, files }, name, folder.href, ""));
    } catch (error) {
      if (!(error instanceof SkillSourceRefusal) || wanted.has(name)) throw error;
      found.push({ name, description, sourcePath: "", fileCount: 0, size: 0, problem: error.message });
    }
  }
  return { pin, found, fetched };
};

/** Lists what a source holds, and fetches the skills named in `wanted` whole. */
export const readSkillSource = (source: SkillSourceV1, wanted: ReadonlySet<string>, token?: string): Promise<SourceReadV1> =>
  source.kind === "github" ? readGithub(source, wanted, token) : readAddress(source, wanted);
