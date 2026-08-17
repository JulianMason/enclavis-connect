import { execFileSync } from "node:child_process";

export const trackedWorktreeStatus = (cwd) => execFileSync(
  "git",
  ["status", "--porcelain=v1", "--untracked-files=no"],
  { cwd, encoding: "utf8" },
).trim();

export const assertCleanTrackedTree = (cwd, stage) => {
  const status = trackedWorktreeStatus(cwd);
  if (status) throw new Error(`preview packaging requires a clean tracked worktree ${stage}:\n${status}`);
};
