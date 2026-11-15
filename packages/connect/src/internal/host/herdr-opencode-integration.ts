/* The certified Herdr integration files inside an OpenCode profile. */
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import JSON5 from "json5";
import type { AgentAttachmentLeafV1 as HerdrAttachmentLeaf } from "../../agent-access/index.js";
import { COMMAND_TIMEOUT_MS, execFileAsync, expectedCanonicalPath, hasExpectedCanonicalPath, isRecord, SYSTEM_PATH } from "./herdr-command.js";

/* The files Herdr 0.9.5 writes; Connect only accepts the Herdr release herdr.dev lists as latest. */
const HERDR_OPENCODE_INTEGRATION_V13 = [
  { path: "plugins/herdr-agent-state.js", sha256: "f70a7d2193f4a9409838b078acee5a35f72f0925af08f63c142ec9cbf0ba5fcd", marker: "// HERDR_INTEGRATION_ID=opencode\n// HERDR_INTEGRATION_VERSION=13\n" },
  { path: "herdr-tui-session.js", sha256: "50659d47db3cf4e7de3028e56f2666a656efaaddc24711b72f5b6baa9f99c5d3", marker: "// HERDR_INTEGRATION_ID=opencode-tui\n// HERDR_INTEGRATION_VERSION=13\n" },
  { path: "herdr-opencode/tui.js", sha256: "a70a9d9de68d24e92e68ceb658e535b59ac55eddbef711888e02c2773c0f9cce", marker: "// HERDR_INTEGRATION_ID=opencode-tui-v2\n// HERDR_INTEGRATION_VERSION=13\n" },
] as const;

/** Every file `herdr integration install opencode` writes in the profile, as the owner names them. */
export const HERDR_OPENCODE_FILES = ["plugins/herdr-agent-state.js", "herdr-tui-session.js", "herdr-opencode/tui.js", "tui.jsonc"] as const;

/** How an integration install ended, with each profile file whose bytes it changed. */
export type OpenCodeIntegrationInstall =
  | { readonly status: "settled"; readonly written: readonly string[] }
  | { readonly status: "failed"; readonly reason: "opencode_profile_not_canonical" | "herdr_integration_install_failed" | "opencode_integration_not_settled"; readonly written: readonly string[]; readonly mismatched: readonly string[] };

const certifiedIntegrationFile = async (path: string, sha256: string, marker: string): Promise<boolean> => {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.isSymbolicLink() || !await hasExpectedCanonicalPath(path)) return false;
    const bytes = await readFile(path);
    return createHash("sha256").update(bytes).digest("hex") === sha256 && bytes.toString("utf8").includes(marker);
  } catch { return false; }
};

const loadsTuiSession = async (configPath: string): Promise<boolean> => {
  try {
    const configFile = await lstat(configPath);
    if (!configFile.isFile() || configFile.isSymbolicLink() || !await hasExpectedCanonicalPath(configPath)) return false;
    const config: unknown = JSON5.parse(await readFile(configPath, "utf8"));
    return isRecord(config) && Array.isArray(config.plugin) && config.plugin.includes("./herdr-tui-session.js");
  } catch { return false; }
};

/** Each path in the profile that is not what Herdr 0.9.5 leaves there. None means OpenCode can open in the pane. */
export const openCodeIntegrationMismatches = async (leaf: HerdrAttachmentLeaf): Promise<readonly string[]> => {
  const effectiveRoot = dirname(leaf.configPath);
  try {
    const root = await lstat(effectiveRoot);
    if (!root.isDirectory() || root.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot)) return [effectiveRoot];
  } catch { return [effectiveRoot]; }
  const files = await Promise.all(HERDR_OPENCODE_INTEGRATION_V13.map(async (file) => await certifiedIntegrationFile(join(effectiveRoot, file.path), file.sha256, file.marker) ? [] : [join(effectiveRoot, file.path)]));
  const tuiConfig = join(effectiveRoot, "tui.jsonc");
  return [...files.flat(), ...(await loadsTuiSession(tuiConfig) ? [] : [tuiConfig])];
};

export const hasCurrentOpenCodeIntegration = async (leaf: HerdrAttachmentLeaf): Promise<boolean> => (await openCodeIntegrationMismatches(leaf)).length === 0;

const fingerprints = async (root: string): Promise<ReadonlyMap<string, string | undefined>> => new Map(await Promise.all(HERDR_OPENCODE_FILES.map(async (file) => {
  const path = join(root, file);
  try { return [path, createHash("sha256").update(await readFile(path)).digest("hex")] as const; } catch { return [path, undefined] as const; }
})));

export const installCurrentOpenCodeIntegration = async (binaryPath: string, leaf: HerdrAttachmentLeaf): Promise<OpenCodeIntegrationInstall> => {
  const effectiveRoot = dirname(leaf.configPath);
  const notCanonical = { status: "failed", reason: "opencode_profile_not_canonical", written: [], mismatched: [effectiveRoot] } as const;
  const [root, config] = await Promise.all([lstat(effectiveRoot), lstat(leaf.configPath)]).catch(() => [undefined, undefined] as const);
  if (root === undefined || config === undefined || !root.isDirectory() || root.isSymbolicLink() || !config.isFile() || config.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot) || !await hasExpectedCanonicalPath(leaf.configPath)) return notCanonical;
  const canonicalEffectiveRoot = expectedCanonicalPath(effectiveRoot);
  const before = await fingerprints(effectiveRoot);
  const written = async (): Promise<readonly string[]> => [...await fingerprints(effectiveRoot)].flatMap(([path, sha]) => sha !== before.get(path) ? [path] : []);
  /* Nothing here throws: whatever stops the install, the owner is told which files changed. */
  let temporaryHome: string | undefined;
  try {
    temporaryHome = await mkdtemp(join(tmpdir(), "enclavis-herdr-integration-"));
    await chmod(temporaryHome, 0o700);
    const configParent = join(temporaryHome, ".config");
    const relocatedRoot = join(configParent, "opencode");
    await mkdir(configParent, { mode: 0o700 });
    await symlink(effectiveRoot, relocatedRoot, "dir");
    const relocation = await lstat(relocatedRoot);
    if (!relocation.isSymbolicLink() || await realpath(relocatedRoot) !== canonicalEffectiveRoot) return notCanonical;
    await execFileAsync(binaryPath, ["integration", "install", "opencode"], {
      cwd: temporaryHome,
      env: { HOME: temporaryHome, PATH: SYSTEM_PATH, LANG: "en_US.UTF-8", OPENCODE_CONFIG: leaf.configPath, OPENCODE_CONFIG_DIR: effectiveRoot },
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    const [settledRoot, settledConfig] = await Promise.all([lstat(effectiveRoot), lstat(leaf.configPath)]);
    if (!settledRoot.isDirectory() || settledRoot.isSymbolicLink() || !settledConfig.isFile() || settledConfig.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot) || !await hasExpectedCanonicalPath(leaf.configPath)) return { ...notCanonical, written: await written() };
    const mismatched = await openCodeIntegrationMismatches(leaf);
    return mismatched.length === 0 ? { status: "settled", written: await written() } : { status: "failed", reason: "opencode_integration_not_settled", written: await written(), mismatched };
  } catch { return { status: "failed", reason: "herdr_integration_install_failed", written: await written(), mismatched: await openCodeIntegrationMismatches(leaf) }; }
  finally { if (temporaryHome !== undefined) await rm(temporaryHome, { recursive: true, force: true }).catch(() => undefined); }
};
