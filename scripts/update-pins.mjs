// Checks every pinned upstream for a newer release, and writes one upstream's update.
//
//   node scripts/update-pins.mjs                       report every pin; changes nothing
//   node scripts/update-pins.mjs --write <name> --out <file>
//                                                      write the newer release of node, browse or deadbolt
//
// --write downloads every pinned file of the new release, checks it against what the upstream
// signs or publishes, and takes each new digest from the downloaded bytes. It then swaps the old
// version, commit and digests for the new ones in every tracked file, checks the pin files say
// exactly what was downloaded, and writes the pull request title and body to --out as JSON.
// Nothing is written when the pin is current. Generated files are rebuilt by the caller after.
import { execFileSync } from "node:child_process";
import { createHash, createPublicKey, verify } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("..", import.meta.url));
const work = process.env.PIN_UPDATE_WORK ?? join(root, ".cache/pin-updates");
const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");
const readJson = (path) => JSON.parse(readFileSync(join(root, path), "utf8"));
const escape = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const fail = (message) => { throw new Error(message); };

const get = async (url) => {
  const response = await fetch(url, { redirect: "follow" });
  if (!response.ok) fail(`${url} answered ${response.status}`);
  return Buffer.from(await response.arrayBuffer());
};
const getJson = async (url) => JSON.parse((await get(url)).toString("utf8"));
const save = (dir, name, bytes) => {
  mkdirSync(join(work, dir), { recursive: true });
  const path = join(work, dir, name);
  writeFileSync(path, bytes);
  return path;
};
const run = (command, args, options = {}) => execFileSync(command, args, { maxBuffer: 1 << 30, ...options });
const tarMember = (archive, member) => run("tar", ["-xzOf", archive, member]);
const zipMember = (archive, member) => run("unzip", ["-p", archive, member]);
const gh = (args) => {
  try {
    return JSON.parse(run("gh", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }));
  } catch (error) {
    throw new Error(error.stderr?.trim() || error.message);
  }
};

// Sigstore check through GitHub artifact attestations: the file was built by a workflow in `repo`.
// Returns the source commit the signing certificate names.
const attestedCommit = (path, repo) => {
  const results = gh(["attestation", "verify", path, "--repo", repo, "--format", "json"]);
  const commits = new Set(results.map((result) => result.verificationResult.signature.certificate.sourceRepositoryDigest));
  if (commits.size !== 1) fail(`${basename(path)}: attestations name ${commits.size} source commits`);
  return [...commits][0];
};
const oneCommit = (commits, name) => {
  const set = new Set(commits);
  if (set.size !== 1) fail(`${name}: the release files were built from ${set.size} different commits`);
  return [...set][0];
};
const numbers = (version) => version.match(/\d+/g).map(Number);
const newer = (left, right) => {
  const [a, b] = [numbers(left), numbers(right)];
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) if ((a[index] ?? 0) !== (b[index] ?? 0)) return (a[index] ?? 0) > (b[index] ?? 0);
  return false;
};

const upstreamPin = (name) => readJson("sources/upstream-pins.json").sources.find((source) => source.name === name) ?? fail(`no pin named ${name}`);
const runtimePins = () => readJson("sources/runtime-pins.json");
const targetsOf = (artifacts) => Object.keys(artifacts);

// npm signs `name@version:integrity` with the registry keys. https://docs.npmjs.com/about-registry-signatures
let registryKeys;
const checkRegistrySignature = async (meta) => {
  registryKeys ??= (await getJson("https://registry.npmjs.org/-/npm/v1/keys")).keys;
  const message = Buffer.from(`${meta.name}@${meta.version}:${meta.dist.integrity}`);
  const good = (meta.dist.signatures ?? []).some((signature) => {
    const key = registryKeys.find((candidate) => candidate.keyid === signature.keyid);
    return key !== undefined && verify("sha256", message, createPublicKey({ key: Buffer.from(key.key, "base64"), format: "der", type: "spki" }), Buffer.from(signature.sig, "base64"));
  });
  if (!good) fail(`${meta.name}@${meta.version}: no registry signature verifies`);
};

const upstreams = {
  node: {
    title: "Node",
    where: "https://nodejs.org/dist/index.json, newest release in the pinned major line",
    current: () => runtimePins().node.version,
    latest: async (current) => {
      const major = `v${numbers(current)[0]}.`;
      return (await getJson("https://nodejs.org/dist/index.json")).map((entry) => entry.version).filter((version) => version.startsWith(major)).map((version) => version.slice(1)).reduce((best, version) => newer(version, best) ? version : best, current);
    },
    note: async () => {
      const latest = (await getJson("https://nodejs.org/dist/index.json")).find((entry) => entry.lts);
      return latest ? `newest LTS overall is ${latest.version.slice(1)}; a new major line is a deliberate change, not an automated one` : "";
    },
    fetch: async (from, to) => {
      const pins = runtimePins();
      const base = `https://nodejs.org/dist/v${to}`;
      const sums = save(`node-${to}`, "SHASUMS256.txt", await get(`${base}/SHASUMS256.txt`));
      const signature = save(`node-${to}`, "SHASUMS256.txt.sig", await get(`${base}/SHASUMS256.txt.sig`));
      // The release team's active keys, as nodejs/node's README tells verifiers to use.
      const keyring = save(`node-${to}`, "pubring.kbx", await get("https://github.com/nodejs/release-keys/raw/HEAD/gpg-only-active-keys/pubring.kbx"));
      run("gpgv", ["--keyring", keyring, signature, sums], { stdio: "pipe" });
      const signed = new Map(readFileSync(sums, "utf8").trim().split("\n").map((line) => line.split(/\s+/).reverse()));
      const pairs = [];
      const archives = new Map();
      for (const target of Object.keys(pins.headless_node).filter((key) => key !== "note")) {
        const pin = pins.headless_node[target];
        const name = pin.archive.replace(from, to);
        const path = save(`node-${to}`, name, await get(`${base}/${name}`));
        const digest = sha256(readFileSync(path));
        if (signed.get(name) !== digest) fail(`${name}: downloaded sha256 ${digest} is not the one in the signed SHASUMS256.txt`);
        archives.set(name, path);
        pairs.push([pin.sha256, digest, `${target} archive`]);
        if (pin.license_sha256 !== undefined) pairs.push([pin.license_sha256, sha256(zipMember(path, `${name.replace(/\.zip$/, "")}/LICENSE`)), `${target} LICENSE`]);
      }
      const host = archives.get(basename(pins.node.url).replace(from, to)) ?? fail("the host Node archive is not in headless_node");
      pairs.push([pins.node.license_sha256, sha256(tarMember(host, pins.node.license_path.replace(from, to))), "packaged runtime LICENSE"]);
      const oldMinor = from.split(".").slice(0, 2).join(".");
      const newMinor = to.split(".").slice(0, 2).join(".");
      return {
        pairs: [...pairs, [from, to, "version"]],
        patterns: [[new RegExp(`(?<=Node )${escape(oldMinor)}(?!\\d|\\.\\d)`, "g"), newMinor]],
        checked: "SHASUMS256.txt is signed by a key in nodejs/release-keys (gpgv). Every archive was downloaded and matches it. The LICENSE digests come from the downloaded archives.",
        warning: "The packaged daemon and the headless packages run on this Node. Test a release preview build and the installed daemon live before merge.",
      };
    },
    check: (to, pairs) => {
      const pins = runtimePins();
      if (pins.node.version !== to || !pins.node.url.includes(`/v${to}/`)) fail("runtime-pins.json node version did not change");
      for (const [, value] of pairs.slice(0, -1)) if (!JSON.stringify(pins).includes(value)) fail(`runtime-pins.json lacks ${value}`);
    },
  },
  browse: {
    title: "OpenCode Browse",
    where: "npm dist-tag latest of @opencode/browse-<target> (the anoma.ly files are the same bytes)",
    current: () => upstreamPin("OpenCode Browse").release,
    latest: async () => {
      const tags = await Promise.all(targetsOf(upstreamPin("OpenCode Browse").release_artifacts).map(async (target) => (await getJson(`https://registry.npmjs.org/@opencode%2fbrowse-${npmTarget(target)}`))["dist-tags"].latest));
      if (new Set(tags).size !== 1) fail(`Browse targets disagree on latest: ${tags.join(", ")}`);
      return tags[0];
    },
    fetch: async (from, to) => {
      const pin = upstreamPin("OpenCode Browse");
      const pairs = [];
      const commits = [];
      for (const [target, artifact] of Object.entries(pin.release_artifacts)) {
        const meta = await getJson(`https://registry.npmjs.org/@opencode%2fbrowse-${npmTarget(target)}/${to}`);
        const bytes = await get(meta.dist.tarball);
        if (`sha512-${createHash("sha512").update(bytes).digest("base64")}` !== meta.dist.integrity) fail(`${meta.name}@${to}: bytes do not match the registry integrity`);
        await checkRegistrySignature(meta);
        const digest = sha256(bytes);
        const mirror = await get(`https://anoma.ly/release/browse/files/${digest}/opencode-browse-${npmTarget(target)}-${to}.tgz`);
        if (!mirror.equals(bytes)) fail(`${target}: the anoma.ly file differs from the npm package`);
        const path = save(`browse-${to}`, `opencode-browse-${npmTarget(target)}-${to}.tgz`, bytes);
        commits.push(attestedCommit(path, "anomalyco/browse"));
        pairs.push([artifact.sha256, digest, `${target} archive`], [artifact.binary_sha256, sha256(tarMember(path, artifact.binary)), `${target} program`]);
      }
      return {
        pairs: [...pairs, [pin.commit, oneCommit(commits, "Browse"), "commit"]],
        patterns: [
          [new RegExp(`(?<=opencode-browse-\\S*?-|OpenCode Browse |\\| Browse \\| )${escape(from)}(?!\\d|\\.\\d)`, "g"), to],
          [new RegExp(`(?<=release |"release": "|version: ")${escape(from)}(?!\\d|\\.\\d)`, "g"), to, (text) => text.includes(pin.commit) || text.includes("opencode-browse")],
        ],
        checked: "Each package matches its npm integrity and registry signature, the anoma.ly file is the same bytes, and a GitHub artifact attestation signed by anomalyco/browse covers it. Program digests come from the downloaded packages.",
        warning: "Browser connections made before this change move to the new program in place. Test that move and Browser itself live before merge.",
      };
    },
    check: (to, pairs) => checkArtifacts(upstreamPin("OpenCode Browse"), to, pairs),
  },
  deadbolt: {
    title: "Deadbolt",
    where: "https://anoma.ly/release/deadbolt/cli/dev.json (the dev channel; there is no stable channel yet)",
    current: () => upstreamPin("Deadbolt").release,
    latest: async () => {
      const release = (await deadboltManifest()).release;
      if (release.revoked_versions?.includes(release.version)) fail(`Deadbolt ${release.version} is revoked`);
      if (release.rollout_percent !== 100) fail(`Deadbolt ${release.version} is still rolling out (${release.rollout_percent}%)`);
      return release.version;
    },
    fetch: async (from, to) => {
      const pin = upstreamPin("Deadbolt");
      const release = (await deadboltManifest()).release;
      if (release.version !== to) fail(`the Deadbolt channel moved to ${release.version} during the run`);
      const pairs = [];
      const commits = [];
      for (const [target, artifact] of Object.entries(pin.release_artifacts)) {
        const entry = release.targets[target.replace(/^darwin/, "macos")] ?? fail(`Deadbolt ${to} has no ${target} build`);
        const bytes = await get(new URL(entry.url, "https://anoma.ly/").href);
        const digest = sha256(bytes);
        if (digest !== entry.sha256 || bytes.length !== entry.size) fail(`${target}: download does not match the manifest`);
        const path = save(`deadbolt-${to}`, basename(entry.url), bytes);
        commits.push(attestedCommit(path, "anomalyco/deadbolt"));
        pairs.push([artifact.sha256, digest, `${target} archive`], [artifact.binary_sha256, sha256(tarMember(path, artifact.binary)), `${target} program`]);
      }
      const commit = oneCommit(commits, "Deadbolt");
      if (release.notes_url !== undefined && !release.notes_url.endsWith(commit)) fail(`the manifest names ${release.notes_url}, the attestation ${commit}`);
      return {
        pairs: [...pairs, [pin.commit, commit, "commit"], [from, to, "version"]],
        patterns: [],
        checked: "Each archive matches the size and sha256 in the anoma.ly manifest, and a GitHub artifact attestation signed by anomalyco/deadbolt covers it. Program digests come from the downloaded archives.",
        warning: "Deadbolt is an alpha build and it holds passwords. This needs a live Logins test before merge: set up Logins, unlock, save a login, fill it, import, and lock again. Logins connections made before this change move to the new program in place; test that move live too.",
      };
    },
    check: (to, pairs) => checkArtifacts(upstreamPin("Deadbolt"), to, pairs),
  },
};

const npmTarget = (target) => target.replace(/^win32/, "windows");
const deadboltManifest = () => getJson("https://anoma.ly/release/deadbolt/cli/dev.json");
const checkArtifacts = (pin, to, pairs) => {
  if (pin.release !== to) fail(`${pin.name}: release did not change`);
  const values = new Set(pairs.map(([, value]) => value));
  for (const artifact of Object.values(pin.release_artifacts)) {
    if (!values.has(artifact.sha256) || !values.has(artifact.binary_sha256)) fail(`${pin.name}: a pinned digest is not one the run downloaded`);
    if (!artifact.url.includes(artifact.sha256) || !artifact.url.includes(to)) fail(`${pin.name}: ${artifact.url} does not name the new file`);
  }
  if (!values.has(pin.commit)) fail(`${pin.name}: commit is not the attested one`);
};

// History is not rewritten. Workflow files cannot be pushed with the workflow token, so a pin
// named there stops the run; workflows read the Node version from .nvmrc instead.
const previousPins = "packages/connect/src/internal/upstream/previous-pins.ts";
const untouched = (path) => path === previousPins || /^(docs\/archive|docs\/adr)\//.test(path) || /(^|\/)(pnpm-lock\.yaml|Cargo\.lock)$/.test(path);
const trackedFiles = () => run("git", ["ls-files", "-z"], { cwd: root, encoding: "utf8" }).split("\0").filter((path) => path !== "" && !untouched(path));
const applyAll = (pairs, patterns) => {
  const changed = new Map();
  for (const path of trackedFiles()) {
    let text;
    try { text = readFileSync(join(root, path), "utf8"); } catch { continue; }
    if (text.includes("\0")) continue;
    let next = text;
    for (const [from, to] of pairs) next = next.split(from).join(to);
    for (const [pattern, to, only] of patterns) if (only === undefined || only(text)) next = next.replace(pattern, to);
    if (next === text) continue;
    if (path.startsWith(".github/workflows/")) fail(`${path} names the pin; move it to a file the workflow token may change`);
    changed.set(path, next);
  }
  for (const [path, next] of changed) writeFileSync(join(root, path), next);
  const left = trackedFiles().filter((path) => {
    try { const text = readFileSync(join(root, path), "utf8"); return pairs.some(([before, after]) => before !== after && before.length >= 40 && text.includes(before)); } catch { return false; }
  });
  if (left.length > 0) fail(`old digests are still named in ${left.join(", ")}`);
  return [...changed.keys()];
};

// The old program digests join the earlier pins, so a connection made with one moves to the new pin in place.
const rememberPrevious = (title, pairs) => {
  const programs = pairs.filter(([, , label]) => label.endsWith(" program"));
  if (programs.length === 0) return [];
  const path = join(root, previousPins);
  const text = readFileSync(path, "utf8");
  const found = /(PREVIOUS_PROGRAM_SHA256S[^=]*= )(\{[\s\S]*?\n\});/.exec(text) ?? fail(`${previousPins} has no PREVIOUS_PROGRAM_SHA256S`);
  const earlier = JSON.parse(found[2]);
  for (const [before, after, label] of programs) {
    const target = label.slice(0, -" program".length);
    earlier[title] ??= {};
    earlier[title][target] = [before, ...(earlier[title][target] ?? [])].filter((digest, index, all) => digest !== after && all.indexOf(digest) === index);
  }
  writeFileSync(path, text.replace(found[0], `${found[1]}${JSON.stringify(earlier, null, 2)};`));
  return [previousPins];
};

const report = async () => {
  for (const [key, upstream] of Object.entries(upstreams)) {
    const current = upstream.current();
    try {
      const latest = await upstream.latest(current);
      const state = newer(latest, current) ? "update" : "current";
      const note = upstream.note ? await upstream.note() : "";
      console.log(`${key}: pinned ${current}, latest ${latest}: ${state}. Source: ${upstream.where}.${note ? ` Note: ${note}.` : ""}`);
    } catch (error) {
      console.log(`${key}: pinned ${current}: check failed: ${error.message}`);
    }
  }
  for (const source of readJson("sources/upstream-pins.json").sources.filter((pin) => pin.release === undefined)) {
    const repo = new URL(source.repository).pathname.slice(1);
    try {
      const branch = gh(["api", `repos/${repo}`]).default_branch;
      let state;
      try {
        state = `${repo} ${branch} is ${gh(["api", `repos/${repo}/compare/${source.commit}...${branch}`]).ahead_by} commits ahead`;
      } catch (error) {
        if (!/no common ancestor/i.test(error.message)) throw error;
        state = `an older line that shares no history with ${repo} ${branch}`;
      }
      console.log(`${source.name}: reference corpus at ${source.commit.slice(0, 12)}; ${state}. Report only.`);
    } catch (error) {
      console.log(`${source.name}: reference corpus at ${source.commit.slice(0, 12)}: check failed: ${error.message}`);
    }
  }
};

const write = async (key, out) => {
  const upstream = upstreams[key] ?? fail(`--write takes one of ${Object.keys(upstreams).join(", ")}`);
  if (out === undefined) fail("--write needs --out <file>");
  const from = upstream.current();
  const to = await upstream.latest(from);
  if (!newer(to, from)) {
    console.log(`${key}: pinned ${from} is current`);
    return;
  }
  const update = await upstream.fetch(from, to);
  const changed = [...applyAll(update.pairs, update.patterns), ...rememberPrevious(upstream.title, update.pairs)];
  upstream.check(to, update.pairs);
  const lines = update.pairs.map(([before, after, label]) => `| ${label} | \`${before}\` | \`${after}\` |`);
  const body = [
    `${upstream.title} ${from} to ${to}. Found at ${upstream.where}.`,
    "",
    `**Before merge:** ${update.warning}`,
    "",
    `**Checked on the runner:** ${update.checked}`,
    "",
    "| Pin | Before | After |", "| --- | --- | --- |", ...lines,
    "",
    "Files changed by the update script:", "", ...changed.map((path) => `- \`${path}\``),
    "",
    "Generated files were rebuilt by the pin update workflow. Nothing merges by itself.",
  ].join("\n");
  writeFileSync(out, JSON.stringify({ title: `Update ${upstream.title} to ${to}`, body }, null, 2));
  console.log(`${key}: ${from} to ${to}; changed ${changed.join(", ")}`);
};

const args = process.argv.slice(2);
const option = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
if (args.includes("--write")) await write(option("--write"), option("--out"));
else await report();
