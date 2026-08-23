import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { basename, join, relative, sep } from "node:path";
import { load } from "js-yaml";
import type { PackageFileV1, PackageManifestV1, PackageSkillContributionV1 } from "../contracts/types.js";
import { canonicalJson } from "../internal/canonical-json.js";

const maximumFiles = 256;
const maximumFileBytes = 2 * 1024 * 1024;
const maximumTotalBytes = 16 * 1024 * 1024;
const sha256 = (bytes: Uint8Array | string): string => createHash("sha256").update(bytes).digest("hex");
const skillNamePattern = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const isText = (value: string | undefined): value is string => Object.prototype.toString.call(value) === "[object String]";

interface SkillFrontmatterV1 {
  readonly name: string;
  readonly description: string;
}

interface SkillFrontmatterCandidateV1 {
  readonly name?: string;
  readonly description?: string;
}

const skillFrontmatter = (skillText: string, directoryName: string): SkillFrontmatterV1 => {
  const match = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(skillText);
  if (match === null) throw new Error("an Agent Skill Package requires YAML frontmatter");
  // SAFETY: this untrusted YAML value remains a candidate until the mapping
  // and both scalar fields have passed the checks directly below.
  const parsed = load(match[1]) as SkillFrontmatterCandidateV1 | null;
  if (parsed === null || Array.isArray(parsed) || Object(parsed) !== parsed) throw new Error("Agent Skill frontmatter must be a mapping");
  if (!isText(parsed.name) || parsed.name.length > 64 || !skillNamePattern.test(parsed.name) || parsed.name !== directoryName) throw new Error("Agent Skill frontmatter name must match its directory");
  if (!isText(parsed.description) || parsed.description.trim().length === 0 || parsed.description.length > 1024) throw new Error("Agent Skill frontmatter description is invalid");
  return { name: parsed.name, description: parsed.description };
};

const safeRelativePath = (root: string, file: string): string => {
  const path = relative(root, file).split(sep).join("/");
  if (path.length === 0 || path.startsWith("../") || path === ".." || path.startsWith("/") || path.includes("\0") || path.split("/").some((part) => part === "" || part === "." || part === "..")) throw new Error("package contains a path outside its root");
  return path;
};

const filesUnder = (current: string, files: string[]): void => {
  const stat = lstatSync(current);
  if (stat.isSymbolicLink()) throw new Error("package symlinks are not supported");
  if (stat.isDirectory()) {
    for (const child of readdirSync(current, { withFileTypes: true })) filesUnder(join(current, child.name), files);
    return;
  }
  if (!stat.isFile()) throw new Error("package contains a non-file entry");
  files.push(current);
  if (files.length > maximumFiles) throw new Error("package contains too many files");
};

/** Normalizes one Agent Skills directory into the same immutable Package shape used by all imports. */
export const normalizeSkillDirectory = (input: {
  readonly rootPath: string;
  readonly locator: string;
  readonly packageId?: string;
  readonly label?: string;
  readonly license?: string;
}): PackageManifestV1 => {
  const root = input.rootPath;
  const all: string[] = [];
  filesUnder(root, all);
  const entries: PackageFileV1[] = [];
  let total = 0;
  for (const file of all.sort()) {
    const bytes = readFileSync(file);
    if (bytes.byteLength > maximumFileBytes) throw new Error(`package file is too large: ${safeRelativePath(root, file)}`);
    total += bytes.byteLength;
    if (total > maximumTotalBytes) throw new Error("package contents exceed the size limit");
    const mode = lstatSync(file).mode;
    entries.push({ path: safeRelativePath(root, file), sha256: sha256(bytes), size: bytes.byteLength, executable: (mode & 0o111) !== 0 });
  }
  const skill = entries.find((entry) => entry.path === "SKILL.md");
  if (skill === undefined) throw new Error("an Agent Skill Package requires a root SKILL.md");
  const skillText = readFileSync(join(root, "SKILL.md"), "utf8");
  const name = basename(root).slice(0, 128) || "skill";
  const frontmatter = skillFrontmatter(skillText, name);
  const contribution: PackageSkillContributionV1 = {
    kind: "skill",
    contributionId: "skill-" + frontmatter.name,
    name: frontmatter.name,
    description: frontmatter.description,
    files: entries,
  };
  const packageId = input.packageId ?? `skill.${name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "")}`;
  // SAFETY: `contribution` is constructed immediately above from the bounded,
  // validated file list, and the literal discriminants are fixed by this
  // normalizer; the assertion cannot introduce an external value.
  const unsigned = { schema: "PackageManifestV1" as const, packageId, revision: 1, label: input.label ?? name, source: { kind: "local_directory" as const, rootPath: root, locator: input.locator }, license: input.license ?? "unknown", rootSha256: "", contributions: [contribution] as readonly PackageSkillContributionV1[] };
  const rootSha256 = sha256(canonicalJson({ ...unsigned, rootSha256: undefined }) ?? "");
  return Object.freeze({ ...unsigned, rootSha256 });
};
