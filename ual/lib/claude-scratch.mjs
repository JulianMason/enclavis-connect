// The session reader goes offline during this journey. Claude's model router must not.
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { accessSync, constants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { request } from "node:http";
import { userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { readDelegation } from "./delegation.mjs";
import { fail, scratch } from "./scratch.mjs";

const astra = "gpt-6.3-astra";

function security(env, args, input) {
  const result = spawnSync("/usr/bin/security", args, { env, input, encoding: "utf8", timeout: 10_000 });
  if (result.status !== 0) fail("Could not verify the isolated Claude keychain.");
  return result.stdout.trim();
}

const selection = env => ["default-keychain", "list-keychains"].map(op => security(env, [op, "-d", "user"])).join("\n");

function prepareKeychain({ home, env }, dir) {
  if (env.ENCLAVIS_CONNECT_HEADLESS !== "on" || env.HOME !== home || home !== join(dir, "home")
    || realpathSync(home) !== home || !/^[a-zA-Z0-9_./-]+$/.test(home)) fail("Expected a fresh scratch HOME.");
  const owner = selection(process.env);
  if (security(env, ["list-keychains", "-d", "user"])) fail("Scratch keychain selection is not empty.");
  const folder = join(home, "Library", "Keychains");
  const file = join(folder, "login.keychain-db");
  mkdirSync(join(home, "Library"), { recursive: true, mode: 0o700 });
  if (realpathSync(join(home, "Library")) !== join(home, "Library")) fail("Unexpected scratch Library.");
  mkdirSync(folder, { mode: 0o700 });
  const cleanup = () => {
    try { if (existsSync(file)) security(env, ["lock-keychain", file]); }
    finally {
      rmSync(folder, { recursive: true, force: true });
      if (selection(process.env) !== owner) fail("Owner keychain selection changed.");
    }
  };
  try {
    const password = randomBytes(32).toString("hex");
    security(env, ["-i"], `create-keychain -p ${password} ${file}\nunlock-keychain -p ${password} ${file}\n`);
    if (realpathSync(file) !== file || selection(env) !== `"${file}"\n"${file}"` || selection(process.env) !== owner) {
      fail("Claude keychain isolation failed.");
    }
    return cleanup;
  } catch (error) { cleanup(); throw error; }
}

// Neither the delegation nor a raw control response belongs in argv, evidence or errors.
function control(socketPath, actionId, operation, input) {
  const body = JSON.stringify({ schema: "connect.control.v1", actionId, operation, input });
  return new Promise((resolve, reject) => {
    const refused = () => reject(new Error(`Scratch ${actionId} ${operation} failed.`));
    const req = request({ agent: false, socketPath, path: "/v1/control/action", method: "POST", headers: {
      "content-type": "application/json", "content-length": Buffer.byteLength(body),
      ...(operation === "commit" ? { "x-connect-confirm": "yes" } : {}),
    } }, res => {
      let text = "";
      res.setEncoding("utf8");
      res.on("error", refused);
      res.on("data", chunk => { text += chunk; if (text.length > 1_048_576) res.destroy(new Error()); });
      res.on("end", () => {
        if (res.statusCode !== 200) return refused();
        try { resolve(JSON.parse(text)); } catch { refused(); }
      });
    });
    req.on("error", refused);
    req.setTimeout(300_000, () => req.destroy(new Error()));
    req.end(body);
  });
}

async function attach(router, endpoint, file, modelId) {
  const socket = join(router.data, "connectd.sock");
  async function apply(action, input) {
    const plan = await control(socket, action, "prepare", input);
    const { planId, planDigest, command } = plan;
    if (plan.status !== "ready" || !planId || !planDigest || command?.kind !== input.kind
      || (input.kind === "add_model" ? command.endpoint !== endpoint || command.provider !== input.provider
        || command.modelKey !== modelId || command.credential?.kind !== "api_key"
        : command.agentId !== "claude-code" || plan.attachmentMode !== "model_only" || plan.skillsToAdd?.length)) {
      fail(`Unexpected scratch ${action} plan.`);
    }
    const result = await control(socket, action, "commit", { planId, planDigest, decision: "approve" });
    if (result.status !== "applied" || result.planId !== planId || result.planDigest !== planDigest) fail(`Scratch ${action} was not applied.`);
    return result;
  }
  await apply("connections.add", { kind: "add_model", authorityId: "local", provider: "openai-compatible", endpoint,
    modelKey: modelId, label: "Subscription", credential: { kind: "api_key", value: readDelegation(file) } });
  const { verification, currentGeneration } = await apply("agents.attach", { kind: "attach_model", agentId: "claude-code" });
  if (verification?.attachmentMode !== "model_only" || verification.modelCanary !== "pass" || verification.mcpToolCanary !== "not_configured") {
    fail("Claude Code did not verify its model-only attachment.");
  }
  const settings = join(router.home, ".claude", "settings.json");
  const expected = `${router.env.ENCLAVIS_CONNECT_SIDECAR} credential-helper --agent claude-code --generation ${currentGeneration} --socket ${socket}`;
  const origin = `http://127.0.0.1:${router.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
  const bytes = readFileSync(settings);
  const { apiKeyHelper, env } = JSON.parse(bytes.toString("utf8"));
  if (apiKeyHelper !== expected || env?.ANTHROPIC_BASE_URL !== origin || env.ENCLAVIS_CONNECT_TOOL_MODE !== "none"
    || env.ANTHROPIC_MODEL !== "claude-sonnet-4-6" || env.ANTHROPIC_API_KEY !== undefined || env.ANTHROPIC_AUTH_TOKEN !== undefined) {
    fail("Claude settings do not belong to this model router.");
  }
  // This adapter alias resolves to the attachment's pinned delegated model only on this router.
  return { settings, bytes, alias: env.ANTHROPIC_MODEL };
}

export async function prepareClaude(ctx, modelId = astra) {
  if (modelId !== astra && modelId !== "gpt-6-luna") fail("Unsupported Claude router model.");
  const { UAL_CLAUDE: binary, UAL_SIDECAR_SHA256: digest, UAL_DELEGATION_FILE: file, UAL_DELEGATION_URL: endpoint } = process.env;
  if (process.platform !== "darwin" || !isAbsolute(binary ?? "") || !/^[a-f0-9]{64}$/.test(digest ?? "")) {
    fail("Claude requires macOS, an absolute UAL_CLAUDE executable and the approved UAL_SIDECAR_SHA256.");
  }
  if (!file || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(endpoint ?? "") || !URL.canParse(endpoint)
    || !ctx.delegatedModels?.includes(`connect-delegation/${modelId}`)) fail(`${modelId} delegation unavailable.`);
  const owner = userInfo().homedir;
  const root = join(owner, ".cache", "enclavis-work");
  if (realpathSync(root) !== root || ctx.home === owner || ctx.env.HOME !== ctx.home || ctx.env.CLAUDE_CONFIG_DIR
    || ctx.env.ENCLAVIS_CONNECT_HEADLESS !== "on" || realpathSync(ctx.home) !== ctx.home || ctx.work !== join(ctx.home, "work")
    || realpathSync(join(ctx.work, "ledger")) !== join(ctx.work, "ledger")) fail("Expected canonical scratch homes and project.");
  const executable = realpathSync(binary);
  accessSync(executable, constants.X_OK);
  const dir = mkdtempSync(join(root, "claude-"));
  let router, lock;
  const close = async () => {
    try { await router?.stop(); }
    finally {
      try { lock?.(); } finally { rmSync(dir, { recursive: true, force: true }); }
    }
  };
  try {
    router = await scratch(dir, { delegate: false });
    const sidecar = router.env.ENCLAVIS_CONNECT_SIDECAR;
    if (createHash("sha256").update(readFileSync(sidecar)).digest("hex") !== digest
      || spawnSync("/usr/bin/codesign", ["--verify", "--strict", sidecar], { stdio: "ignore", timeout: 10_000 }).status !== 0) {
      fail("Unverified Claude router sidecar.");
    }
    const program = join(router.bin, "claude");
    symlinkSync(executable, program);
    router.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE = `claudeual.${randomUUID()}`;
    lock = prepareKeychain(router, dir);
    await router.start();
    const { settings, bytes, alias } = await attach(router, endpoint, file, modelId);
    // Only the real turns use the reader's default transcript root. The canary and
    // managed settings stay in the router HOME, even when the reader restarts.
    const transcripts = join(ctx.home, ".claude");
    mkdirSync(transcripts, { mode: 0o700 });
    const ask = async (prompt, resume) => {
      if (realpathSync(program) !== executable || realpathSync(settings) !== settings || !readFileSync(settings).equals(bytes)
        || realpathSync(transcripts) !== transcripts) fail("The isolated Claude route changed.");
      const result = await router.type('exec "$PROGRAM" --bare --settings "$SETTINGS" --model "$ALIAS" --strict-mcp-config --tools "" --permission-mode dontAsk --print --output-format json'
        + (resume ? ' --resume "$SESSION"' : "") + ' -- "$QUESTION"', {
        cwd: join(ctx.work, "ledger"), env: { CLAUDE_CONFIG_DIR: transcripts, PROGRAM: program, SETTINGS: settings, ALIAS: alias, QUESTION: prompt, SESSION: resume ?? "" },
      });
      let reply;
      try { reply = JSON.parse(result.out); } catch { fail("Claude Code returned invalid JSON."); }
      if (result.code !== 0 || reply?.type !== "result" || reply.subtype !== "success" || reply.is_error !== false
        || typeof reply.result !== "string" || reply.permission_denials?.length) fail("Expected a successful tool-free Claude Code turn.");
      return { session: reply.session_id, answer: reply.result };
    };
    return { ask, close };
  } catch (error) { await close(); throw error; }
}
