import { execFileSync } from "node:child_process";
import { relative, resolve } from "node:path";

export const trackedWorktreeStatus = (cwd) => execFileSync(
  "git",
  ["status", "--porcelain=v1", "--untracked-files=no"],
  { cwd, encoding: "utf8" },
).trim();

const untrackedWorktreeStatus = (cwd) => execFileSync(
  "git",
  ["status", "--porcelain=v1", "--untracked-files=all", "-z"],
  { cwd, encoding: "utf8" },
).split("\0").filter((entry) => entry.startsWith("?? ")).map((entry) => entry.slice(3));

const allowedUntrackedRoots = ["artifacts", "apps/desktop/dist", "apps/desktop/src-tauri/target", "packages/connect/dist", ".cache", "docs/live-proof"];
const isAllowedUntrackedPath = (cwd, path) => allowedUntrackedRoots.some((root) => {
  const relativePath = relative(resolve(cwd), resolve(cwd, path)).split("\\").join("/");
  return relativePath === root || relativePath.startsWith(`${root}/`);
});

export const assertCleanTrackedTree = (cwd, stage) => {
  const status = trackedWorktreeStatus(cwd);
  if (status) throw new Error(`preview packaging requires a clean tracked worktree ${stage}:\n${status}`);
  const disallowed = untrackedWorktreeStatus(cwd).filter((path) => !isAllowedUntrackedPath(cwd, path));
  if (disallowed.length) throw new Error(`preview packaging requires release inputs to be tracked or ignored ${stage}; untracked non-ignored files:\n${disallowed.join("\n")}`);
};
