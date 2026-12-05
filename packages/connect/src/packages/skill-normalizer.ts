import { createHash } from "node:crypto";
import { basename } from "node:path";
import { load } from "js-yaml";
import type { PackageFileV1, PackageManifestV1, PackageSkillContributionV1 } from "../contracts/types.js";
import { portableRelativePath, readBoundedTree } from "../internal/bounded-files.js";
import { canonicalJson } from "../internal/canonical-json.js";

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

export const skillFrontmatter = (skillText: string, directoryName: string): SkillFrontmatterV1 => {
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

/** Normalizes one Agent Skills directory into the same immutable Package shape used by all imports. */
export const normalizeSkillDirectory = (input: {
  readonly rootPath: string;
  readonly locator: string;
  readonly packageId?: string;
  readonly label?: string;
  readonly license?: string;
}): PackageManifestV1 => {
  const root = input.rootPath;
  const files = readBoundedTree(root);
  for (const file of files) portableRelativePath(file.path);
  const entries: PackageFileV1[] = files.map((file) => ({ path: file.path, sha256: sha256(file.bytes), size: file.bytes.byteLength, executable: file.executable }));
  const skill = files.find((file) => file.path === "SKILL.md");
  if (skill === undefined) throw new Error("an Agent Skill Package requires a root SKILL.md");
  const skillText = skill.bytes.toString("utf8");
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
