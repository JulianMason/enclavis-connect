/* The certified Herdr integration files inside an OpenCode profile. */
import { createHash } from "node:crypto";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { chmod, lstat, mkdir, mkdtemp, readFile, realpath, rm, symlink } from "node:fs/promises";
import JSON5 from "json5";
import type { AgentAttachmentLeafV1 as HerdrAttachmentLeaf } from "../../agent-access/index.js";
import { COMMAND_TIMEOUT_MS, execFileAsync, expectedCanonicalPath, hasExpectedCanonicalPath, isRecord, SYSTEM_PATH } from "./herdr-command.js";

const HERDR_OPENCODE_INTEGRATION_V12 = [
  { path: "plugins/herdr-agent-state.js", sha256: "1a6aebf6632324fec63d1de226737b9fa6b35f3ddb51ce687439e66b6c7cb475", marker: "// HERDR_INTEGRATION_ID=opencode\n// HERDR_INTEGRATION_VERSION=12\n" },
  { path: "herdr-tui-session.js", sha256: "f9b5c2db169b0f0c38a78bc2c8341178673bc0d00e5f7057765aea73ddc57f95", marker: "// HERDR_INTEGRATION_ID=opencode-tui\n// HERDR_INTEGRATION_VERSION=12\n" },
] as const;

const certifiedIntegrationFile = async (path: string, sha256: string, marker: string): Promise<boolean> => {
  try {
    const file = await lstat(path);
    if (!file.isFile() || file.isSymbolicLink() || !await hasExpectedCanonicalPath(path)) return false;
    const bytes = await readFile(path);
    return createHash("sha256").update(bytes).digest("hex") === sha256 && bytes.toString("utf8").includes(marker);
  } catch { return false; }
};

export const hasCurrentOpenCodeIntegration = async (leaf: HerdrAttachmentLeaf): Promise<boolean> => {
  try {
    const effectiveRoot = dirname(leaf.configPath);
    const root = await lstat(effectiveRoot);
    if (!root.isDirectory() || root.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot)) return false;
    const certified = await Promise.all(HERDR_OPENCODE_INTEGRATION_V12.map((file) => certifiedIntegrationFile(join(effectiveRoot, file.path), file.sha256, file.marker)));
    if (!certified.every(Boolean)) return false;
    const configPath = join(effectiveRoot, "tui.jsonc");
    const configFile = await lstat(configPath);
    if (!configFile.isFile() || configFile.isSymbolicLink() || !await hasExpectedCanonicalPath(configPath)) return false;
    const config: unknown = JSON5.parse(await readFile(configPath, "utf8"));
    return isRecord(config) && Array.isArray(config.plugin) && config.plugin.includes("./herdr-tui-session.js");
  } catch { return false; }
};

export const installCurrentOpenCodeIntegration = async (binaryPath: string, leaf: HerdrAttachmentLeaf): Promise<void> => {
  const effectiveRoot = dirname(leaf.configPath);
  const [root, config] = await Promise.all([lstat(effectiveRoot), lstat(leaf.configPath)]);
  if (!root.isDirectory() || root.isSymbolicLink() || !config.isFile() || config.isSymbolicLink() || !await hasExpectedCanonicalPath(effectiveRoot) || !await hasExpectedCanonicalPath(leaf.configPath)) throw new Error("OpenCode integration target is not canonical");
  const canonicalEffectiveRoot = expectedCanonicalPath(effectiveRoot);
  const temporaryHome = await mkdtemp(join(tmpdir(), "enclavis-herdr-integration-"));
  try {
    await chmod(temporaryHome, 0o700);
    const configParent = join(temporaryHome, ".config");
    const relocatedRoot = join(configParent, "opencode");
    await mkdir(configParent, { mode: 0o700 });
    await symlink(effectiveRoot, relocatedRoot, "dir");
    const relocation = await lstat(relocatedRoot);
    if (!relocation.isSymbolicLink() || await realpath(relocatedRoot) !== canonicalEffectiveRoot) throw new Error("OpenCode integration relocation changed before apply");
    await execFileAsync(binaryPath, ["integration", "install", "opencode"], {
      cwd: temporaryHome,
      env: { HOME: temporaryHome, PATH: SYSTEM_PATH, LANG: "en_US.UTF-8", OPENCODE_CONFIG: leaf.configPath, OPENCODE_CONFIG_DIR: effectiveRoot },
      timeout: COMMAND_TIMEOUT_MS,
      maxBuffer: 1024 * 1024,
      encoding: "utf8",
    });
    const [settledRoot, settledConfig, settledRelocation] = await Promise.all([lstat(effectiveRoot), lstat(leaf.configPath), lstat(relocatedRoot)]);
    if (!settledRoot.isDirectory() || settledRoot.isSymbolicLink() || !settledConfig.isFile() || settledConfig.isSymbolicLink() || !settledRelocation.isSymbolicLink() || await realpath(relocatedRoot) !== canonicalEffectiveRoot || !await hasExpectedCanonicalPath(effectiveRoot) || !await hasExpectedCanonicalPath(leaf.configPath) || !await hasCurrentOpenCodeIntegration(leaf)) throw new Error("OpenCode integration did not settle exactly");
  } finally {
    await rm(temporaryHome, { recursive: true, force: true });
  }
};
