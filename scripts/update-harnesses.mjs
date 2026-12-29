// Checks each coding harness Connect drives against its newest upstream release.
//
//   node scripts/update-harnesses.mjs                      report every harness; changes nothing
//   node scripts/update-harnesses.mjs --write <codex|opencode|kimi-code> --out <file>
//                                                          pin the newest release inside the proven range
//   node scripts/update-harnesses.mjs --gaps --out <file>  write one issue for each harness past its range
//
// --write downloads each platform's file of the new release, checks it against what the upstream
// signs or publishes, and adds a record for it to the acquisition registry. The earlier records
// stay, so a copy Connect installed before still matches its receipt and Connect can go back to it.
// The proven range in each adapter moves only by hand, after the new version passes a live test.
import { createHash } from "node:crypto";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkRegistrySignature, fail, get, getJson, newer, root, run, save, sha256, zipMember } from "./update-pins.mjs";

const registryPath = "packages/connect/src/agent-access/acquisition-registry.ts";
const read = (path) => readFileSync(join(root, path), "utf8");
const stable = (version) => /^\d+\.\d+\.\d+$/.test(version);
const newest = (versions) => versions.reduce((best, version) => best === undefined || newer(version, best) ? version : best, undefined);

// Each feed gives every stable version and the one the vendor marks latest. A vendor may renumber,
// so the newest number is not always its latest. The abbreviated npm document is used because the
// full one for @openai/codex names every platform build and is large.
const npm = (name) => async () => {
  const response = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2f")}`, { headers: { accept: "application/vnd.npm.install-v1+json" } });
  if (!response.ok) fail(`${name} answered ${response.status}`);
  const document = await response.json();
  return { versions: Object.keys(document.versions).filter(stable), latest: document["dist-tags"].latest };
};
const github = (repo, prefix) => async () => {
  const api = (path, jq) => run("gh", ["api", "--paginate", path, "--jq", jq], { encoding: "utf8" }).split("\n").filter((tag) => tag.startsWith(prefix)).map((tag) => tag.slice(prefix.length));
  const versions = api(`repos/${repo}/releases?per_page=100`, ".[] | select(.draft or .prerelease | not) | .tag_name").filter(stable);
  return { versions, latest: api(`repos/${repo}/releases/latest`, ".tag_name")[0] ?? newest(versions) };
};

// Keyed by Connect's agent id. Cursor publishes no feed Connect can read.
const harnesses = {
  opencode: { title: "OpenCode", adapter: "opencode", feed: npm("@opencode/cli"), where: "npm @opencode/cli" },
  codex: { title: "Codex CLI", adapter: "codex", feed: npm("@openai/codex"), where: "npm @openai/codex" },
  "kimi-code": { title: "Kimi Code", adapter: "kimi", feed: github("MoonshotAI/kimi-code", "@moonshot-ai/kimi-code@"), where: "GitHub releases of MoonshotAI/kimi-code" },
  pi: { title: "Pi", adapter: "pi", feed: npm("@earendil-works/pi-coding-agent"), where: "npm @earendil-works/pi-coding-agent" },
  "claude-code": { title: "Claude Code", adapter: "claude", feed: npm("@anthropic-ai/claude-code"), where: "npm @anthropic-ai/claude-code" },
  "kilo-code": { title: "Kilo Code", adapter: "kilo", feed: npm("@kilocode/cli"), where: "npm @kilocode/cli" },
  droid: { title: "Droid", adapter: "droid", feed: npm("droid"), where: "npm droid" },
  "grok-build": { title: "Grok Build", adapter: "grok", feed: npm("@xai-official/grok"), where: "npm @xai-official/grok" },
  hermes: { title: "Hermes", adapter: "hermes", feed: github("NousResearch/hermes-agent", "v"), where: "GitHub releases of NousResearch/hermes-agent" },
  openclaw: { title: "OpenClaw", adapter: "openclaw", feed: npm("openclaw"), where: "npm openclaw" },
  "cursor-cli": { title: "Cursor CLI", adapter: "cursor" },
};

const provedRange = (adapter) => {
  const text = read(`packages/connect/src/internal/agents/adapters/${adapter}.ts`);
  const bound = (name) => text.match(new RegExp(`const ${name} = \\[(\\d+), (\\d+), (\\d+)\\]`))?.slice(1).join(".");
  // An adapter with no provedBelow has no ceiling: every release from provedFrom on is in range.
  const range = { from: bound("provedFrom") ?? fail(`${adapter}.ts has no provedFrom`), below: bound("provedBelow") };
  return { ...range, text: `${range.from} or later${range.below === undefined ? "" : `, below ${range.below}`}`, holds: (version) => !newer(range.from, version) && (range.below === undefined || newer(range.below, version)) };
};
const look = async (agentId) => {
  const harness = harnesses[agentId];
  const range = provedRange(harness.adapter);
  if (harness.feed === undefined) return { harness, range };
  const { versions, latest } = await harness.feed();
  // Nothing past the vendor's latest, the same rule Connect follows when it updates by itself.
  return { harness, range, latest, inRange: newest(versions.filter((version) => range.holds(version) && !newer(version, latest))) };
};

// The registry is an array of records split by "}, {" lines. The last record for a platform wins.
const records = () => read(registryPath).split("\n}, {\n");
const field = (block, key) => block.match(new RegExp(`^  ${key}: "([^"]*)",?$`, "m"))?.[1];
const setField = (block, key, value) => {
  if (field(block, key) === undefined) fail(`a record has no ${key}`);
  return block.replace(new RegExp(`^(  ${key}: )"[^"]*"`, "m"), `$1${JSON.stringify(value)}`);
};
const pinned = (agentId) => {
  const latest = new Map();
  for (const block of records()) if (field(block, "agentId") === agentId && field(block, "installer") !== undefined) latest.set(`${field(block, "platform")}-${field(block, "architecture")}`, block);
  if (latest.size === 0) fail(`${agentId} has no Connect managed record`);
  return latest;
};
const pinnedVersion = (agentId) => newest([...pinned(agentId).values()].map((block) => field(block, "packageVersion") ?? field(block, "archiveVersion")));

const integrity = (bytes) => `sha512-${createHash("sha512").update(bytes).digest("base64")}`;
// An npm harness is a main package and one platform package per target. `platform` names the
// platform package's registry path for a version and target.
const npmRecord = (main, platform) => async (block, to, target) => {
  const mainMeta = await getJson(`https://registry.npmjs.org/${main.replace("/", "%2f")}/${to}`);
  const platformMeta = await getJson(`https://registry.npmjs.org/${platform(to, target)}`);
  for (const meta of [mainMeta, platformMeta]) {
    if (integrity(await get(meta.dist.tarball)) !== meta.dist.integrity) fail(`${meta.name}@${meta.version}: bytes do not match the registry integrity`);
    await checkRegistrySignature(meta);
  }
  return [["packageVersion", to], ["packageIntegrity", mainMeta.dist.integrity], ["platformPackageVersion", platformMeta.version], ["platformPackageIntegrity", platformMeta.dist.integrity]]
    .reduce((next, [key, value]) => setField(next, key, value), block);
};
const npmChecked = "The main package and each platform package match their npm integrity and an npm registry signature.";
const managed = {
  codex: { checked: npmChecked, record: npmRecord("@openai/codex", (to, target) => `@openai%2fcodex/${to}-${target}`) },
  opencode: { checked: npmChecked, record: npmRecord("@opencode/cli", (to, target) => `@opencode%2fcli-${target}/${to}`) },
  "kimi-code": {
    checked: "Each zip matches the sha256 GitHub publishes for the release asset and holds the kimi program. The release tag points at a commit GitHub verified.",
    record: async (block, to, target) => {
      const tag = encodeURIComponent(`@moonshot-ai/kimi-code@${to}`);
      const release = JSON.parse(run("gh", ["api", `repos/MoonshotAI/kimi-code/releases/tags/${tag}`], { encoding: "utf8" }));
      const name = `kimi-code-${target}.zip`;
      const asset = release.assets.find((candidate) => candidate.name === name) ?? fail(`Kimi Code ${to} has no ${name}`);
      const url = `https://github.com/MoonshotAI/kimi-code/releases/download/${tag}/${name}`;
      const path = save(`kimi-code-${to}`, name, await get(url));
      const digest = sha256(readFileSync(path));
      if (asset.digest !== `sha256:${digest}`) fail(`${name}: downloaded sha256 ${digest} is not the published ${asset.digest}`);
      zipMember(path, field(block, "executableRelativePath"));
      const commit = JSON.parse(run("gh", ["api", `repos/MoonshotAI/kimi-code/commits/${tag}`], { encoding: "utf8" }));
      if (commit.commit.verification?.verified !== true) fail(`Kimi Code ${to}: the release commit is not verified`);
      const key = run("gpg", ["--list-packets"], { input: commit.commit.verification.signature, encoding: "utf8", stdio: ["pipe", "pipe", "ignore"] }).match(/keyid ([0-9A-F]{16})/)?.[1] ?? fail("no key id in the commit signature");
      return [["archiveUrl", url], ["archiveVersion", to], ["archiveSha256", digest], ["signingIdentity", `GitHub verified release commit ${commit.sha.slice(0, 7)} (GPG ${key})`]]
        .reduce((next, [name, value]) => setField(next, name, value), block);
    },
  },
};

const report = async () => {
  for (const agentId of Object.keys(harnesses)) {
    try {
      const { harness, range, latest, inRange } = await look(agentId);
      if (latest === undefined) { console.log(`${agentId}: proven ${range.text}; no public release feed. Check by hand.`); continue; }
      const gap = range.holds(latest) ? "inside the proven range" : `past the proven range (newest inside it: ${inRange ?? "none"})`;
      const pin = managed[agentId] ? ` Connect pins ${pinnedVersion(agentId)}.` : "";
      console.log(`${agentId}: latest ${latest}, ${gap}. Proven ${range.text}.${pin} Source: ${harness.where}.`);
    } catch (error) {
      console.log(`${agentId}: check failed: ${error.message}`);
    }
  }
};

const write = async (agentId, out) => {
  const update = managed[agentId] ?? fail(`--write takes one of ${Object.keys(managed).join(", ")}`);
  if (out === undefined) fail("--write needs --out <file>");
  const { harness, range, latest, inRange } = await look(agentId);
  const from = pinnedVersion(agentId);
  if (inRange === undefined || !newer(inRange, from)) {
    console.log(`${agentId}: pinned ${from} is the newest release inside ${range.text}`);
    return;
  }
  const added = [];
  for (const [target, block] of pinned(agentId)) added.push(await update.record(block, inRange, target));
  const text = read(registryPath);
  const anchor = "\n}, {\n  agentId: \"pi\",";
  if (!text.includes(anchor)) fail("the registry has no Pi record to insert before");
  writeFileSync(join(root, registryPath), text.replace(anchor, `\n}, {\n${added.join("\n}, {\n")}${anchor}`));
  if (pinnedVersion(agentId) !== inRange) fail("the registry does not pin the new version");
  let docs = [];
  try {
    docs = run("git", ["grep", "-l", "-F", from, "--", "docs"], { cwd: root, encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch (error) {
    if (error.status !== 1 || error.stdout) throw error;
  }
  const body = [
    `${harness.title} ${from} to ${inRange}, the newest release inside the proven range ${range.text}. Found at ${harness.where}.${newer(latest, inRange) ? ` The newest release overall is ${latest}; that one needs the adapter proved first.` : ""}`,
    "",
    `**Before merge:** run the attach journey and the harness update journey under \`ual/journeys/\` against ${inRange} on a scratch Connect. Connect installs this version for new owners and updates earlier Connect managed copies to it by itself.`,
    "",
    `**Checked on the runner:** ${update.checked}`,
    "",
    `The update script added one record for each of ${[...pinned(agentId).keys()].join(", ")} to \`${registryPath}\`. The ${from} records stay for receipts and rollback.`,
    ...(docs.length > 0 ? ["", `These docs still name ${from}; update them in this branch:`, "", ...docs.map((path) => `- \`${path}\``)] : []),
    "",
    "Nothing merges by itself.",
  ].join("\n");
  writeFileSync(out, JSON.stringify({ title: `Update ${harness.title} to ${inRange}`, body }, null, 2));
  console.log(`${agentId}: ${from} to ${inRange}`);
};

const gaps = async (out) => {
  if (out === undefined) fail("--gaps needs --out <file>");
  const issues = [];
  for (const agentId of Object.keys(harnesses)) {
    const { harness, range, latest, inRange } = await look(agentId);
    if (latest === undefined || range.holds(latest)) continue;
    issues.push({
      title: `${harness.title} is past its proven range`,
      body: [
        `${harness.title} ${latest} is out (${harness.where}). Connect has proved ${range.text}, so it does not attach ${latest} and does not update to it.`,
        "",
        `Newest release inside the range: ${inRange ?? "none"}.`,
        "",
        `To close this, run ${harness.title} ${latest} end to end on a scratch Connect: attach it, ask it to use a Connect tool, approve one call, and see it in Activity. Then widen \`provedBelow\` in \`packages/connect/src/internal/agents/adapters/${harness.adapter}.ts\` and change the adapter if the new version needs it.`,
        "",
        "The harness update workflow keeps this issue current and closes it when the range covers the newest release.",
      ].join("\n"),
    });
  }
  writeFileSync(out, JSON.stringify(issues, null, 2));
  console.log(issues.map((issue) => issue.title).join("\n") || "every harness is inside its proven range");
};

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (args.includes("--write")) await write(option("--write"), option("--out"));
else if (args.includes("--gaps")) await gaps(option("--out"));
else await report();
