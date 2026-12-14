import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";

// No Git transport. Move only the reviewed object range between local stores and
// create one ref with an absent-old-value transaction. Never inherit Git settings.
const git = (cwd: string, args: string[], input?: Buffer | string, limit = 256_000): Promise<Buffer> => new Promise((resolve, reject) => {
  const child = execFile("/usr/bin/git", ["--no-replace-objects", "-c", "core.hooksPath=/dev/null", "-c", "core.fsmonitor=false",
    "-c", "protocol.allow=never", "-c", "gc.auto=0", ...args], {
    cwd, encoding: "buffer", timeout: 30_000, maxBuffer: limit,
    env: { PATH: "/usr/bin:/bin", HOME: "/dev/null", GIT_CONFIG_GLOBAL: "/dev/null", GIT_CONFIG_NOSYSTEM: "1",
      GIT_TERMINAL_PROMPT: "0", GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", LC_ALL: "C" },
  }, (error, out) => error ? reject(new Error("Git verification failed")) : resolve(out));
  child.stdin?.on("error", reject).end(input);
});
const text = async (cwd: string, ...args: string[]) => new TextDecoder("utf-8", { fatal: true }).decode(await git(cwd, args));
function requireProof(ok: unknown): asserts ok { if (!ok) throw new Error("Unverified publication"); }
const identity = (path: string) => {
  const info = statSync(path);
  requireProof(info.isDirectory() && realpathSync(path) === path && info.uid === process.getuid?.() && !(info.mode & 0o022));
  return `${info.dev}:${info.ino}`;
};
const config = async (repo: string) => (await text(repo, "config", "--local", "--no-includes", "--null", "--list")).split("\0").filter(Boolean);
const ordinary = (dir: string) => {
  requireProof(lstatSync(join(dir, "config")).isFile());
  requireProof(!["shallow", "info/grafts", "objects/info/alternates", "commondir", "config.worktree"].some(name => existsSync(join(dir, name))));
  return [identity(dir), identity(join(dir, "objects")), identity(join(dir, "refs"))];
};
export async function publishSource(folder: string) {
  const dir = join(folder, ".git");
  const source = ordinary(dir);
  const entries = await config(folder);
  requireProof(entries.every(line => /^(?:core\.(?:repositoryformatversion|filemode|bare|logallrefupdates|ignorecase|precomposeunicode|autocrlf)|remote\.origin\.(?:url|fetch)|branch\..+\.(?:remote|merge)|user\.(?:name|email))\n/.test(line)));
  const urls = entries.filter(line => /^remote\..*\.url\n/i.test(line));
  requireProof(urls.length === 1 && urls[0]!.startsWith("remote.origin.url\n"));
  const destination = urls[0]!.slice("remote.origin.url\n".length);
  requireProof(!/[\p{Cc}\p{Cf}]/u.test(destination));
  let remote: string[] | undefined;
  if (isAbsolute(destination)) {
    requireProof(!destination.startsWith(folder + "/") && destination !== folder);
    remote = ordinary(destination);
    for (const path of ["objects/pack", "refs/heads", "refs/heads/enclavis", "refs/heads/enclavis/wake"]) {
      const dir = join(destination, path);
      if (lstatSync(dir, { throwIfNoEntry: false })) identity(dir);
    }
    requireProof(!existsSync(join(destination, "logs")) && !existsSync(join(destination, "worktrees")));
    const settings = await config(destination);
    requireProof(settings.includes("core.bare\ntrue") && settings.every(entry => /^core\.(repositoryformatversion|filemode|bare|ignorecase|precomposeunicode)\n(?:0|true|false)$/.test(entry)));
    requireProof(await text(destination, "rev-parse", "--is-bare-repository") === "true\n");
    requireProof(await text(destination, "rev-parse", "--absolute-git-dir") === `${destination}\n`);
  } else requireProof(/^https:\/\/github\.com\/[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/.test(destination));
  const head = (await text(folder, "rev-parse", "--verify", "HEAD^{commit}")).trim();
  requireProof(/^[a-f0-9]{40}$/.test(head));
  const fingerprint = createHash("sha256").update(JSON.stringify([source, destination, remote, head])).digest("hex");
  return { fingerprint, destination, head };
}

type Target = { folder: string; ref: string; fingerprint: string; branch: string; resultCommit: string };
const tip = async (repo: string, ref: string) => {
  const row = await text(repo, "for-each-ref", "--format=%(refname) %(objectname) %(symref)", ref);
  if (!row) return undefined;
  const sha = row.split(" ")[1];
  requireProof(sha && /^[a-f0-9]{40}$/.test(sha) && row === `${ref} ${sha} \n`);
  return sha;
};
export async function inspectPublication(target: Target) {
  const { folder, branch, resultCommit } = target;
  const ref = `refs/heads/${branch}`;
  const { destination, head: base, fingerprint } = await publishSource(folder);
  requireProof(fingerprint === target.fingerprint && /^refs\/heads\/[a-zA-Z0-9._/-]+$/.test(target.ref) && /^[a-f0-9]{40}$/.test(resultCommit));
  requireProof(/^enclavis\/wake\/[a-f0-9]{10}$/.test(branch) && ref !== target.ref);
  requireProof(await text(folder, "symbolic-ref", "--no-recurse", "HEAD") === `${target.ref}\n` && await tip(folder, target.ref) === base && await tip(folder, ref) === resultCommit);
  let present = false;
  if (isAbsolute(destination)) {
    requireProof(await tip(destination, target.ref) === base);
    const existing = await tip(destination, ref);
    requireProof(!existing || existing === resultCommit);
    present = existing === resultCommit;
  }
  // Require a linear history from the exact already-shared base. Review every
  // intermediate change, even if a later change reverted it. Never truncate.
  const commits = (await text(folder, "rev-list", "--reverse", "--parents", `${base}..${resultCommit}`)).trim().split("\n");
  requireProof(commits.length <= 32);
  let parent = base, history = "";
  for (const row of commits) {
    const sha = row.split(" ")[0]!;
    requireProof(/^[a-f0-9]{40}$/.test(sha) && row === `${sha} ${parent}`);
    const message = await text(folder, "cat-file", "commit", sha);
    const diff = await text(folder, "diff-tree", "-p", "--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--ignore-submodules=none", "--full-index", parent, sha, "--");
    requireProof(diff && !/Binary files |Subproject commit |[\p{Cf}\uFFFD]/u.test(diff + message));
    history += `Commit ${sha}\n${message}\n${diff}\n`;
    requireProof(Buffer.byteLength(history) <= 180_000 && !/[\x00-\x08\x0b-\x1f\x7f-\x9f]/.test(history));
    parent = sha;
  }
  requireProof(parent === resultCommit && base !== resultCommit);
  return { branch, destination, ref, base, resultCommit, history, commits: commits.map(row => row.split(" ")[0]!), present };
}

export type Delivery = { destination: string; digest: string; verifiedAt?: string };

export async function publishLocal(target: Target, reviewed: Awaited<ReturnType<typeof inspectPublication>>, allowed: () => boolean,
  owner: { delivery?: Delivery }, digest: string, save: () => void) {
  const { destination, ref, base, resultCommit } = reviewed;
  requireProof(isAbsolute(destination) && allowed());
  // A saved intent without a receipt may have reached the ref transaction.
  // Even absence is inconclusive: another actor could have removed the ref.
  const first = owner.delivery === undefined;
  const create = first && !reviewed.present;
  requireProof(create || reviewed.present);
  if (create) {
    const pack = await git(target.folder, ["pack-objects", "--stdout", "--revs", "--no-reuse-delta", "--no-reuse-object"], `${resultCommit}\n^${base}\n`, 16 * 1024 * 1024);
    requireProof(JSON.stringify(await inspectPublication(target)) === JSON.stringify(reviewed) && allowed());
    await git(destination, ["index-pack", "--stdin", "--strict"], pack);
  }
  requireProof(JSON.stringify(await inspectPublication(target)) === JSON.stringify(reviewed) && allowed());
  const verifyObjects = async (present: boolean) => {
    await git(destination, ["fsck", "--strict", "--no-dangling", "--no-reflogs", resultCommit]);
    requireProof(JSON.stringify(await inspectPublication(target)) === JSON.stringify({ ...reviewed, present }) && allowed());
  };
  if (create) {
    await verifyObjects(false);
    requireProof(!owner.delivery);
    owner.delivery = { destination, digest };
    save();
    await git(destination, ["update-ref", "--no-deref", "--stdin"], `verify ${target.ref} ${base}\ncreate ${ref} ${resultCommit}\n`);
  }
  await verifyObjects(true);
  requireProof(await tip(destination, ref) === resultCommit && allowed());
  const attempt = owner.delivery;
  requireProof(!attempt ? first && !create : attempt.destination === destination && attempt.digest === digest);
  owner.delivery = { destination, digest, verifiedAt: new Date().toISOString() };
  save();
}
