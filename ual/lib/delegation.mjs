// Runs a journey's harnesses on the owner's own models, through a model delegation from the installed Connect.
// UAL_DELEGATION_FILE names a file that holds the delegation (ecd_) and nothing else, mode 0600.
// UAL_DELEGATION_URL names the installed Connect's loopback model address, http://127.0.0.1:<port>/v1.
// The credential stays in that file. OpenCode and Pi read it there on each call, and Codex gets it from a
// wrapper that reads it as Codex starts. It is never printed, saved as evidence or written anywhere else.
// A journey then names a model as connect-delegation/<model id>, for example in UAL_TOKEN_MODELS.
import { closeSync, constants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export const delegationProvider = "connect-delegation";
/** The owner's model every delegated journey uses, named by UAL_DELEGATION_MODEL (default gpt-6.2-sol). */
export const delegatedModel = process.env.UAL_DELEGATION_MODEL ?? "gpt-6.2-sol";
/** The model a phone journey's harness talks to: the delegated model, or without a delegation the loopback echo served as `ual`. */
export const journeyModel = process.env.UAL_DELEGATION_FILE
  ? { provider: delegationProvider, id: delegatedModel }
  : { provider: "ual", id: "echo" };
const shape = /^ecd_[A-Za-z0-9_-]{43}$/;
const loopback = /^http:\/\/127\.0\.0\.1:\d{1,5}\/v1$/;

/** The delegation in the file, after the file proves it is the owner's alone. Errors never quote the file. */
export const readDelegation = (file) => {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 128) throw new Error("Expected a private delegation file.");
    if ((stat.mode & 0o777) !== 0o600) throw new Error("The delegation file must be mode 0600.");
    if (stat.uid !== process.getuid()) throw new Error("The delegation file must belong to you.");
    const token = readFileSync(fd, "utf8").trim();
    if (!shape.test(token)) throw new Error("Expected exactly one model delegation.");
    return token;
  } finally { closeSync(fd); }
};

const quote = value => `'${value.replaceAll("'", "'\\''")}'`;
const codexWrapper = (file, program) => `#!/bin/sh\nUAL_DELEGATION_KEY="$(/bin/cat ${quote(file)})" exec ${quote(program)} "$@"\n`;

export function verifiedCodex(ctx) {
  const path = join(ctx.bin, "codex");
  const stat = lstatSync(path);
  const target = realpathSync(process.env.UAL_CODEX);
  return stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o022) &&
    lstatSync(target).isFile() && readFileSync(path, "utf8") === codexWrapper(process.env.UAL_DELEGATION_FILE, target);
}

/** Rewrites a config file through `change`, keeping what is already in it. */
export const merged = (path, read, change, write) => {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  writeFileSync(path, write(change(existsSync(path) ? read(readFileSync(path, "utf8")) : undefined)), { mode: 0o600 });
};

/**
 * Points the scratch harnesses at the installed Connect's model address. It checks the file, then asks that
 * Connect for its model list, so a wrong address or an ended delegation stops the journey before it starts.
 * Returns the model ids the delegation reaches, each as the journey names it.
 */
export const useDelegation = async (ctx, { file = process.env.UAL_DELEGATION_FILE, url = process.env.UAL_DELEGATION_URL } = {}) => {
  if (!url || !loopback.test(url)) throw new Error("Set UAL_DELEGATION_URL to the installed Connect's model address, http://127.0.0.1:<port>/v1.");
  const token = readDelegation(file);
  const listed = await fetch(`${url}/models`, { redirect: "error", signal: AbortSignal.timeout(15_000), headers: { authorization: `Bearer ${token}` } }).catch(() => undefined);
  if (listed === undefined) throw new Error(`Nothing answered at ${url}. Is the installed Connect running?`);
  if (listed.status !== 200) throw new Error(`The installed Connect answered ${listed.status} to the delegation. Issue a new one if it ended.`);
  const ids = ((await listed.json()).data ?? []).map((model) => model.id).filter((id) => typeof id === "string");
  if (ids.length === 0) throw new Error("The delegation reaches no models.");

  merged(join(ctx.home, ".config/opencode/opencode.json"), JSON.parse, (held = {}) => ({
    $schema: "https://opencode.ai/config.json", ...held,
    provider: { ...held.provider, [delegationProvider]: { name: "Connect delegation", npm: "@ai-sdk/openai-compatible", options: { baseURL: url, apiKey: `{file:${file}}` }, models: Object.fromEntries(ids.map((id) => [id, { name: id }])) } },
  }), (value) => `${JSON.stringify(value, null, 2)}\n`);
  merged(join(ctx.home, ".pi/agent/models.json"), JSON.parse, (held = {}) => ({
    ...held, providers: { ...held.providers, [delegationProvider]: { baseUrl: url, api: "openai-completions", apiKey: `!/bin/cat ${quote(file)}`, models: ids.map((id) => ({ id })) } },
  }), (value) => `${JSON.stringify(value, null, 2)}\n`);
  const codex = join(ctx.bin, "codex");
  // The scratch PATH links codex to the program; the link becomes a wrapper once.
  if (existsSync(codex) && lstatSync(codex).isSymbolicLink()) {
    // Codex syncs its curated plugins with a git fetch that outlives Codex, so the scratch would not stop clean.
    merged(join(ctx.home, ".codex/config.toml"), (text) => text, (held = "") => `${held}${held && !held.endsWith("\n") ? "\n" : ""}
[model_providers.${delegationProvider}]
name = "Connect delegation"
base_url = "${url}"
env_key = "UAL_DELEGATION_KEY"
wire_api = "responses"

[features]
plugins = false
`, (text) => text);
    const program = realpathSync(codex);
    rmSync(codex);
    writeFileSync(codex, codexWrapper(file, program), { mode: 0o700, flag: "wx" });
  }
  return ids.map((id) => `${delegationProvider}/${id}`);
};
