import { execFile } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, realpathSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { RoomWakeModeV1, RoomWakeSettleProjectV1 } from "@enclavis/connect-sdk/contracts";
import type { EnclavisRoomWakeFinishV1, EnclavisRoomWakeLandingV1, EnclavisRoomWakeSnapshotV1, EnclavisRoomWakeWorkV1 } from "../../../contracts/types.js";
import { accountIdPattern, isFinish, isWork } from "./room-wake-levels.js";

// The agent never runs in the owner's folder: act gets a worktree of the linked repo, propose and
// ask get one of a Connect owned bare clone, so ignored and uncommitted files never reach it. A
// worktree is a copy of the code, not a sandbox: the agent still runs as the owner.

export type RoomWakeLinkV1 = EnclavisRoomWakeSnapshotV1["links"][number];
export type RoomWakeProposalV1 = EnclavisRoomWakeSnapshotV1["proposals"][number];
export type RoomWakeChangeV1 = { readonly agentKey: string; readonly enabled: boolean } | { readonly agentKey: string; readonly allowProposals: boolean } | { readonly projectId: string; readonly folder: string | null } | { readonly proposalId: string; readonly decision: "accept" | "discard" } | { readonly projects: "refresh" }
  | { readonly agentKey: string; readonly audience: string; readonly work: EnclavisRoomWakeWorkV1; readonly finish: EnclavisRoomWakeFinishV1; readonly confirmed?: boolean } | { readonly agentKey: string; readonly audience: string; readonly remove: true } | { readonly landingId: string; readonly undo: true } | { readonly landingId: string; readonly seen: true };
export interface RoomWakeCheckoutV1 { readonly mode: RoomWakeModeV1; readonly repo: string; readonly worktree: string; readonly gitDir: string; readonly branch: string; readonly startCommit: string; readonly dirty: boolean }

const diffLimit = 200_000;
const projectIdPattern = /^[A-Za-z0-9_][A-Za-z0-9._:-]{0,127}$/;
export const roomWakeProjectId = (value: unknown): value is string => typeof value === "string" && projectIdPattern.test(value);

/** The one owner change shape the control route, the CLI and the Account screen send. */
export const parseRoomWakeChange = (value: unknown): RoomWakeChangeV1 | undefined => {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
  const item = value as Record<string, unknown>; const keys = Object.keys(item).sort().join(",");
  const agentKey = typeof item.agentKey === "string" && /^[A-Za-z0-9._:-]{1,128}$/.test(item.agentKey) ? item.agentKey : undefined;
  if (keys === "agentKey,enabled" && agentKey !== undefined && typeof item.enabled === "boolean") return { agentKey, enabled: item.enabled };
  if (keys === "agentKey,allowProposals" && agentKey !== undefined && typeof item.allowProposals === "boolean") return { agentKey, allowProposals: item.allowProposals };
  if (keys === "folder,projectId" && roomWakeProjectId(item.projectId) && (item.folder === null || (typeof item.folder === "string" && item.folder.length > 0 && item.folder.length <= 4096))) return { projectId: item.projectId, folder: item.folder };
  if (keys === "decision,proposalId" && typeof item.proposalId === "string" && /^[a-f0-9-]{36}$/.test(item.proposalId) && (item.decision === "accept" || item.decision === "discard")) return { proposalId: item.proposalId, decision: item.decision };
  if (keys === "projects" && item.projects === "refresh") return { projects: "refresh" };
  const audience = typeof item.audience === "string" && (item.audience === "teammates" || item.audience === "own" || (item.audience.startsWith("account:") && accountIdPattern.test(item.audience.slice(8)))) ? item.audience : undefined;
  if ((keys === "agentKey,audience,finish,work" || (keys === "agentKey,audience,confirmed,finish,work" && typeof item.confirmed === "boolean")) && agentKey !== undefined && audience !== undefined && isWork(item.work) && isFinish(item.finish)) return { agentKey, audience, work: item.work, finish: item.finish, ...(item.confirmed === true ? { confirmed: true } : {}) };
  if (keys === "agentKey,audience,remove" && agentKey !== undefined && audience?.startsWith("account:") && item.remove === true) return { agentKey, audience, remove: true };
  const landingId = typeof item.landingId === "string" && /^[a-f0-9-]{36}$/.test(item.landingId) ? item.landingId : undefined;
  if (keys === "landingId,undo" && landingId !== undefined && item.undo === true) return { landingId, undo: true };
  if (keys === "landingId,seen" && landingId !== undefined && item.seen === true) return { landingId, seen: true };
  return undefined;
};

class GitFailure extends Error {}
const git = (cwd: string, args: readonly string[], extra: NodeJS.ProcessEnv = {}): Promise<string> => new Promise((resolve, reject) => {
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C", ...extra };
  for (const name of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_OBJECT_DIRECTORY", "GIT_COMMON_DIR"]) delete env[name];
  execFile("git", ["-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false", ...args], { cwd, env, maxBuffer: 32 * 1024 * 1024, timeout: 120_000 }, (error, stdout, stderr) => {
    if (error === null) resolve(stdout); else reject(new GitFailure(String(stderr || error.message).trim().split("\n")[0] ?? "git failed"));
  });
});
// The agent can rewrite its worktree's .git file and .gitattributes. So a step in the worktree names the git folder Connect
// recorded when it made the worktree, and reads attributes from the start commit, so a filter or textconv the agent planted
// never runs. Git before 2.40 ignores GIT_ATTR_SOURCE; there only drivers in the owner's own config can be named.
const inWorktree = (checkout: RoomWakeCheckoutV1, args: readonly string[]): Promise<string> =>
  git(checkout.worktree, [`--git-dir=${checkout.gitDir}`, `--work-tree=${checkout.worktree}`, ...args], { GIT_ATTR_SOURCE: checkout.startCommit });
const quiet = (work: Promise<unknown>): Promise<void> => work.then(() => undefined, () => undefined);
let serial: Promise<unknown> = Promise.resolve();
// ponytail: one lock for every git step of room wake; per repo locks if wakes queue behind each other.
const locked = <T>(work: () => Promise<T>): Promise<T> => { const next = serial.then(work, work); serial = next.catch(() => undefined); return next; };

/** The repo root of a folder the owner links, or the plain reason it cannot be linked. */
export const linkFolder = async (folder: string): Promise<{ readonly root: string } | { readonly refused: string }> => {
  if (!isAbsolute(folder) || !existsSync(folder)) return { refused: "That folder does not exist on this Mac. Choose the full path of a folder." };
  let root: string;
  try { root = realpathSync((await git(folder, ["rev-parse", "--show-toplevel"])).trim()); }
  catch { return { refused: "That folder is not inside a git repository. Choose a folder in a repository." }; }
  try { await git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]); }
  catch { return { refused: "That repository has no commits yet. Make a first commit, then link it." }; }
  return { root };
};

const checkoutPath = (root: string, projectId: string): string => join(root, "checkouts", projectId);
// Only ever the Connect owned clone: the owner's repo may hold unreachable objects they still want.
const dropUnreachable = (clone: string): Promise<void> => quiet(git(clone, ["prune", "--expire=now"]));

/** Makes the wake's worktree on a new branch at the linked repo's current HEAD. */
export const prepareCheckout = (root: string, link: RoomWakeLinkV1, mode: RoomWakeModeV1, wakeId: string): Promise<RoomWakeCheckoutV1> => locked(async () => {
  const branch = `enclavis/wake/${wakeId.replace(/[^a-f0-9]/g, "").slice(-10) || Date.now().toString(36)}`;
  const worktree = join(root, "worktrees", branch.slice("enclavis/wake/".length));
  mkdirSync(join(root, "worktrees"), { recursive: true, mode: 0o700 });
  const dirty = (await git(link.folder, ["status", "--porcelain", "--untracked-files=normal"])).trim().length > 0;
  let repo = link.folder;
  let startCommit = (await git(link.folder, ["rev-parse", "--verify", "HEAD^{commit}"])).trim();
  if (mode !== "act") {
    repo = checkoutPath(root, link.projectId);
    if (!existsSync(join(repo, "HEAD"))) { mkdirSync(repo, { recursive: true, mode: 0o700 }); await git(repo, ["init", "--bare", "--quiet"]); }
    await git(repo, ["fetch", "--quiet", "--no-tags", "--no-recurse-submodules", link.folder, "HEAD"]);
    startCommit = (await git(repo, ["rev-parse", "--verify", "FETCH_HEAD^{commit}"])).trim();
  }
  await git(repo, ["worktree", "add", "--quiet", "-b", branch, worktree, startCommit]);
  const gitDir = (await git(worktree, ["rev-parse", "--absolute-git-dir"])).trim();
  return { mode, repo, worktree, gitDir, branch, startCommit, dirty };
});

const identity = async (link: RoomWakeLinkV1): Promise<string[]> => {
  const read = async (key: string): Promise<string> => (await git(link.folder, ["config", "--get", key]).catch(() => "")).trim();
  const [name, email] = await Promise.all([read("user.name"), read("user.email")]);
  return [...(name ? ["-c", `user.name=${name}`] : []), ...(email ? ["-c", `user.email=${email}`] : [])];
};

const removeWorktree = async (checkout: Pick<RoomWakeCheckoutV1, "repo" | "worktree">): Promise<void> => {
  await quiet(git(checkout.repo, ["worktree", "remove", "--force", checkout.worktree]));
  rmSync(checkout.worktree, { recursive: true, force: true });
  await quiet(git(checkout.repo, ["worktree", "prune"]));
};

/** Ends a wake's worktree. A completed act or propose wake commits its changes on the branch; anything else keeps nothing.
 * The diff is cut at the limit; diffCut says so, and also when an act wake's diff could not be read, which never fails the wake. */
export const finishCheckout = (checkout: RoomWakeCheckoutV1, link: RoomWakeLinkV1, keep: boolean, message: string): Promise<{ readonly settle: RoomWakeSettleProjectV1; readonly files: readonly string[]; readonly diff: string; readonly diffCut: boolean }> => locked(async () => {
  let files: string[] = []; let resultCommit: string | null = null; let diff = ""; let diffCut = false;
  try {
    if (keep) {
      await inWorktree(checkout, ["add", "--all"]);
      files = (await inWorktree(checkout, ["diff", "--cached", "--name-only", "-z", "--no-ext-diff", "--no-textconv"])).split("\0").filter(Boolean);
      if (files.length > 0 && checkout.mode !== "ask") {
        await inWorktree(checkout, [...await identity(link), "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", message]);
        resultCommit = (await inWorktree(checkout, ["rev-parse", "HEAD"])).trim();
        const full = await inWorktree(checkout, ["diff", "--no-color", "--no-ext-diff", "--no-textconv", checkout.startCommit, resultCommit]).catch((error: unknown) => { if (checkout.mode === "propose") throw error; return undefined; });
        diff = (full ?? "").slice(0, diffLimit); diffCut = full === undefined || full.length > diffLimit;
      }
    }
  } finally {
    await removeWorktree(checkout);
    if (resultCommit === null) await quiet(git(checkout.repo, ["branch", "-D", checkout.branch]));
    if (resultCommit === null && checkout.mode !== "act") await dropUnreachable(checkout.repo);
  }
  return { settle: { startCommit: checkout.startCommit, resultCommit, branch: resultCommit === null ? null : checkout.branch, filesChanged: files.length, dirty: checkout.dirty }, files, diff, diffCut };
});

const hasBranch = (repo: string, branch: string): Promise<boolean> => git(repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]).then(() => true, () => false);
// Git's own words name commands and paths and go to the log; the owner reads what is wrong and what to do.
const acceptRefused = async (folder: string, repo: string, proposal: RoomWakeProposalV1): Promise<string> => {
  const name = proposal.projectName;
  if (!existsSync(folder)) return `The folder linked to ${name} is not on this Mac any more. Link it again, then accept.`;
  if (!await hasBranch(repo, proposal.branch)) return `This change is no longer on this Mac, so it cannot be added to ${name}. Discard it.`;
  if (await hasBranch(folder, proposal.branch)) return `Your folder for ${name} already has a branch named ${proposal.branch} with other work. Rename or delete that branch, then accept again.`;
  return `Connect could not add the change to ${name}. Your folder was not changed. Try again in a moment.`;
};
/** Accept fetches the proposal's branch into the owner's linked repo as a branch; discard deletes it. Neither merges nor pushes. */
export const decideProposal = (root: string, proposal: RoomWakeProposalV1, link: RoomWakeLinkV1 | undefined, accept: boolean): Promise<string | undefined> => locked(async () => {
  const repo = checkoutPath(root, proposal.projectId);
  if (accept) {
    if (link === undefined) return `Link ${proposal.projectName} to a folder on this Mac, then accept again.`;
    try { await git(link.folder, ["fetch", "--quiet", "--no-tags", repo, `refs/heads/${proposal.branch}:refs/heads/${proposal.branch}`]); }
    catch (error) {
      console.error(JSON.stringify({ event: "room_wake_accept_failed", message: error instanceof Error ? error.message : "git failed" }));
      return acceptRefused(link.folder, repo, proposal);
    }
  }
  await quiet(git(repo, ["branch", "-D", proposal.branch]));
  await dropUnreachable(repo);
  return undefined;
});

const lastPart = (path: string): string => path.replace(/\/+$/, "").split("/").pop() || path;
const onBranch = async (folder: string): Promise<string> => (await git(folder, ["symbolic-ref", "--quiet", "--short", "HEAD"]).catch(() => "")).trim();
/** Why the owner's folder cannot take a merge now, or nothing when it is clean, on a branch and not inside another git step. */
const unready = async (folder: string): Promise<string | undefined> => {
  if (await onBranch(folder) === "") return "the folder is not on a branch";
  if ((await git(folder, ["status", "--porcelain", "--untracked-files=normal"])).trim().length > 0) return "the folder has changes that are not committed";
  for (const step of ["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "rebase-merge", "rebase-apply"]) {
    const path = (await git(folder, ["rev-parse", "--git-path", step])).trim();
    if (existsSync(isAbsolute(path) ? path : join(folder, path))) return "the folder is in the middle of another git step";
  }
  return undefined;
};

/** Lands a finished change without a click: its branch goes into the owner's folder, and with merge it is merged into the
 * checked out branch only when the folder is clean and the merge has no conflict. Anything else keeps the branch and says why.
 * Never pushes, never forces and never touches uncommitted work. */
export const landChange = (root: string, link: RoomWakeLinkV1, input: { readonly branch: string; readonly fromClone: boolean; readonly merge: boolean; readonly message: string }): Promise<{ readonly into?: string; readonly mergeCommit?: string; readonly fellBack?: string } | { readonly failed: string }> => locked(async () => {
  const { branch } = input;
  if (input.fromClone) {
    const repo = checkoutPath(root, link.projectId);
    try { await git(link.folder, ["fetch", "--quiet", "--no-tags", repo, `refs/heads/${branch}:refs/heads/${branch}`]); }
    catch (error) { return { failed: error instanceof Error ? error.message : "git failed" }; }
    await quiet(git(repo, ["branch", "-D", branch]));
    await dropUnreachable(repo);
  }
  if (!input.merge) return {};
  const into = await onBranch(link.folder);
  const why = await unready(link.folder);
  if (why !== undefined) return { fellBack: why };
  if (!await git(link.folder, ["merge-tree", "--write-tree", "--no-messages", "HEAD", branch]).then(() => true, () => false)) return { fellBack: `it does not merge cleanly into ${into}` };
  // A merge silently replaces an ignored file at a path the change adds, so such a file stops it.
  const base = (await git(link.folder, ["merge-base", "HEAD", branch])).trim();
  const added = (await git(link.folder, ["diff", "--name-only", "-z", "--diff-filter=A", base, branch])).split("\0").filter(Boolean);
  if (added.some((file) => existsSync(join(link.folder, file)))) return { fellBack: "a file it adds already exists in the folder" };
  try { await git(link.folder, [...await identity(link), "merge", "--quiet", "--no-ff", "--no-edit", "--no-gpg-sign", "-m", input.message, branch]); }
  catch {
    // ponytail: the owner can edit between the checks and the merge; abort puts back the clean tree the checks saw.
    await quiet(git(link.folder, ["merge", "--abort"]));
    return { fellBack: `git could not merge it into ${into}` };
  }
  return { into, mergeCommit: (await git(link.folder, ["rev-parse", "HEAD"])).trim() };
});

/** Undoes a landing where that is honest: a branch nobody moved is deleted, and a merge is reverted only when the revert is clean. */
export const undoLanding = (link: RoomWakeLinkV1, landing: EnclavisRoomWakeLandingV1): Promise<{ readonly undone: "deleted" | "reverted" } | { readonly refused: string }> => locked(async () => {
  const folder = link.folder;
  if (landing.result === "branch") {
    const head = (await git(folder, ["rev-parse", "--verify", "--quiet", `refs/heads/${landing.branch}`]).catch(() => "")).trim();
    if (head === "") return { undone: "deleted" };
    if (head !== landing.resultCommit) return { refused: `Branch ${landing.branch} has new commits, so Connect left it. Delete it yourself when you are sure.` };
    try { await git(folder, ["branch", "-D", landing.branch]); } catch (error) { return { refused: `Connect could not delete branch ${landing.branch}: ${error instanceof Error ? error.message : "git failed"}` }; }
    return { undone: "deleted" };
  }
  const merge = landing.mergeCommit ?? "";
  const how = `To undo it yourself, run git revert -m 1 ${merge.slice(0, 12)} on ${landing.into} in ${lastPart(folder)} once your work is saved.`;
  if (await onBranch(folder) !== landing.into) return { refused: `Your folder is not on ${landing.into} now. ${how}` };
  const why = await unready(folder);
  if (why !== undefined) return { refused: `Connect did not undo it because ${why}. ${how}` };
  if (!await git(folder, ["merge-base", "--is-ancestor", merge, "HEAD"]).then(() => true, () => false)) return { refused: `That merge is no longer on ${landing.into}, so there is nothing to undo.` };
  if (!await git(folder, ["merge-tree", "--write-tree", "--no-messages", `--merge-base=${merge}`, "HEAD", `${merge}^1`]).then(() => true, () => false)) return { refused: `Undoing it now would conflict with later work on ${landing.into}. ${how}` };
  try { await git(folder, [...await identity(link), "revert", "--no-edit", "--no-gpg-sign", "-m", "1", merge]); }
  catch { await quiet(git(folder, ["revert", "--abort"])); return { refused: `git could not undo it. ${how}` }; }
  return { undone: "reverted" };
});

/** After a restart nothing runs: every worktree goes, and an unfinished wake's branch goes unless it is an act branch holding a commit. */
export const sweepCheckouts = (root: string, unfinished: readonly RoomWakeCheckoutV1[], links: readonly RoomWakeLinkV1[], stopped: Promise<unknown>): Promise<void> => locked(async () => {
  await stopped;
  for (const checkout of unfinished) {
    await removeWorktree(checkout);
    const head = (await git(checkout.repo, ["rev-parse", "--verify", "--quiet", `refs/heads/${checkout.branch}`]).catch(() => "")).trim();
    if (head !== "" && (checkout.mode !== "act" || head === checkout.startCommit)) await quiet(git(checkout.repo, ["branch", "-D", checkout.branch]));
    if (checkout.mode !== "act") await dropUnreachable(checkout.repo);
  }
  rmSync(join(root, "worktrees"), { recursive: true, force: true });
  const checkouts = existsSync(join(root, "checkouts")) ? readdirSync(join(root, "checkouts")).map((name) => join(root, "checkouts", name)) : [];
  for (const repo of [...checkouts, ...links.map((link) => link.folder)]) await quiet(git(repo, ["worktree", "prune"]));
});

export const commitMessage = (requestedBy: string, projectName: string, prompt: string): string => {
  const line = prompt.replace(/\s+/g, " ").trim();
  return `Room request from ${requestedBy || "a teammate"} in ${projectName}\n\n${line.length > 500 ? `${line.slice(0, 497)}...` : line}\n`;
};
