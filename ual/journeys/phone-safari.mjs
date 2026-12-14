// Operator-assisted only. No browser harness, asset interception, simulated connectivity or passkeys.
import { createHash, randomBytes, randomInt } from "node:crypto";
import { createReadStream, readdirSync, readFileSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";
import { Writable } from "node:stream";
import { beforeStart as isolated } from "./phone-visibility.mjs";
import { steps as images } from "./phone-images.mjs";
import { delegationProvider } from "../lib/delegation.mjs";
import { dist, relay } from "../lib/phone.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Physical iPhone: Safari, real passkey and Home Screen alerts";
export const needs = ["opencode", "codex"];
const route = `${delegationProvider}/gpt-6.3-astra`;
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const origin = `https://${relay}`;
const ask = async (prompt, expected, hidden = false) => {
  const output = hidden ? new Writable({ write(_chunk, _encoding, done) { done(); } }) : process.stdout;
  const reader = createInterface({ input: process.stdin, output, terminal: true, historySize: 0 });
  const cancel = new AbortController();
  reader.once("SIGINT", () => cancel.abort());
  try {
    process.stdout.write(`\n${prompt}\n> `);
    const signal = AbortSignal.any([cancel.signal, AbortSignal.timeout(hidden ? 240_000 : 600_000)]);
    const answer = (await reader.question("", { signal })).trim();
    if (!expected.test(answer)) fail("Missing or incorrect physical observation. Stop and record the failure.");
    return answer;
  } finally { reader.close(); }
};
const observe = async (ctx, name, prompt) => {
  await ask(`${prompt}\nOnly if all items passed, type ${name}. Otherwise type fail.`, new RegExp(`^${name}$`));
  return ctx.save(`${name}.json`, JSON.stringify({ operatorConfirmed: prompt, at: new Date().toISOString() }));
};

const daemonHash = async path => {
  const hash = createHash("sha256");
  for await (const chunk of createReadStream(path)) hash.update(chunk);
  return hash.digest("hex");
};
// scratch() uses the delegation. Verify prerequisites before it runs.
export const preflight = async state => {
  const daemon = await daemonHash(join(repo, "artifacts/connectd-macos-arm64"));
  if (daemon !== process.env.UAL_SIDECAR_SHA256) fail("Wrong packaged daemon.");
  state.render = createRequire(join(repo, "apps/web/package.json"))("uqr").renderUnicodeCompact;
  if (typeof state.render !== "function") fail("No QR renderer.");
  const device = await ask("Dedicated physical test iPhone only, clean Safari and Home Screen origin, no owner account or data. Enter iPhone model number and iOS version, e.g. iPhone 16 Pro iOS 18.5", /^iPhone \d{1,2}(?: (?:Pro|Max|Plus|mini|Air)){0,2} iOS (?:1[89]|[2-9]\d)\.\d+(?:\.\d+)?$/);
  const approved = JSON.parse(process.env.UAL_PHONE_ASSETS);
  const assets = {};
  const entry = readFileSync(join(dist, "index.html"), "utf8").match(/src="\/?(_assets\/index-[\w-]+\.js)"/)?.[1];
  if (!entry) fail("No hashed phone entry script in the approved build.");
  for (const name of ["index.html", entry, "sw.js", "phone-alerts.js"]) {
    const local = readFileSync(join(dist, name));
    if (sha(local) !== approved[name]) fail(`Unapproved local ${name}.`);
    if (name === "sw.js" && !/importScripts\([^)]*phone-alerts\.js/.test(local.toString())) fail("The packaged service worker lacks alerts.");
    if (name === "phone-alerts.js" && !local.includes("notificationclick")) fail("Missing alert click handler.");
    assets[name] = approved[name];
  }
  for (const [name, digest] of Object.entries(assets)) {
    const response = await fetch(`${origin}/${name}`, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(15_000) });
    const mime = response.headers.get("content-type") ?? "";
    if (response.status !== 200 || !(name.endsWith(".js") ? /javascript/i : /^text\/html\b/i).test(mime) || sha(Buffer.from(await response.arrayBuffer())) !== digest) fail(`Deployed ${name} has the wrong type or differs from the approved phone build.`);
  }
  state.receipt = { operatorReported: device, daemon, origin, assets, route };
};
export const beforeStart = async (ctx, state) => {
  if (!state.receipt || await daemonHash(ctx.env.ENCLAVIS_CONNECT_SIDECAR) !== state.receipt.daemon) fail("Wrong scratch daemon.");
  state.identity = ctx.save("physical.json", JSON.stringify(state.receipt));
  await isolated(ctx);
  // Scratch runs cleanup in reverse. Its RSS sampler saves before this callback.
  ctx.onStop(() => {
    const logs = readdirSync(ctx.evidence).filter(name => /^phone-rss-\d+\.json$/.test(name));
    if (logs.length !== 1) fail("Expected one daemon RSS record.");
    const { samples, exit, signal } = JSON.parse(readFileSync(join(ctx.evidence, logs[0]), "utf8"));
    const peakKiB = samples.reduce((peak, row) => Math.max(peak, row.rssKiB), 0);
    ctx.save("memory.json", JSON.stringify({ samples: samples.length, peakKiB, exit, signal }));
    if (exit !== null || signal !== null || samples.length < 5 || !(peakKiB > 0 && peakKiB < 512 * 1024)) fail("Scratch daemon failed the physical-run memory gate.");
  });
};

// Keep only scratch operation facts. Never write an invite, matching code, assertion or device key to evidence.
const ledger = async (ctx, state, name) => {
  const paired = await active(ctx);
  if (paired.length !== 1 || paired[0].deviceId !== state.device) fail("The original scratch phone is no longer the only active pairing.");
  const result = await ctx.type(`sqlite3 -readonly -json "$DB" "SELECT seq,stage,operation,target,status,body_bytes,body_sha256 FROM phone_actions WHERE device_id IN (SELECT device_id FROM paired_devices WHERE kind='phone' AND removed_at IS NULL) ORDER BY seq"`, { env: { DB: join(ctx.data, "connect.sqlite") } });
  if (result.code) fail("Cannot read the scratch phone ledger.");
  const all = JSON.parse(result.out || "[]");
  const recent = all.filter(row => row.seq > (state.seq ?? 0));
  const rows = recent.filter(row => row.stage === "answered");
  state.seq = all.at(-1)?.seq ?? 0;
  const path = ctx.save(`${name}-ledger.json`, JSON.stringify(recent));
  const has = (operation, status = 200, target) => rows.some(row => row.operation === operation && row.status === status && (!target || row.target === target));
  const sent = all.filter(row => row.operation === "session.prompt.guarded");
  const prompts = sent.filter(row => row.stage === "answered");
  const approvals = all.filter(row => row.operation.startsWith("permission.reply"));
  const once = sha(JSON.stringify({ decision: "once" }));
  const decisions = approvals.map(row => `${row.stage}:${row.status}`).join(",");
  if (sent.length !== prompts.length * 2 || sent.some((row, i) => row.target !== `POST /api/session/${state.wire}/prompt` ||
      row.stage !== (i % 2 ? "answered" : "asked") || row.body_sha256 !== prompts[Math.floor(i / 2)]?.body_sha256) ||
      prompts.some(row => row.status !== 200) || new Set(prompts.map(row => row.body_sha256)).size !== prompts.length ||
      decisions !== (name === "allowed" ? "asked:null,answered:428,asked:null,answered:204" : "") ||
      approvals.some((row, i) => row.body_sha256 !== once || row.target !== approvals[0].target ||
        row.operation !== (i < 2 ? "permission.reply" : "permission.reply with passkey"))) fail("Unexpected or unfinished admission or decision.", path);
  return { path, has, prompts, rows };
};
const native = async (ctx, state, count) => {
  // Decode the complete file once. A multibyte character can straddle two shell output chunks.
  const file = join(ctx.dir, "physical-export.json");
  let saved;
  try {
    const result = await ctx.type('opencode session export --standalone "$ID" > "$FILE"', { env: { ID: state.session, FILE: file } });
    if (result.code) fail("Scratch session export failed.");
    try { saved = JSON.parse(readFileSync(file, "utf8")); } catch { fail("Unreadable scratch export."); }
  } finally { rmSync(file, { force: true }); }
  const { info, messages } = saved;
  const users = messages.filter(row => row.type === "user");
  const replies = messages.filter(row => row.type === "assistant");
  const onRoute = model => `${model?.providerID}/${model?.id}` === route;
  if (info.id !== state.session || users.length !== count || messages.indexOf(replies.at(-1)) < messages.indexOf(users.at(-1)) ||
      (info.model && !onRoute(info.model)) || messages.some(row => (row.model || row.type === "assistant" || row.type === "model-switched") && !onRoute(row.model)) ||
      replies.some(row => row.error)) fail("Unexpected turn count, failure or model route.");
  return { users, replies };
};
const transcript = async (ctx, state, count) => {
  const { users, replies } = await native(ctx, state, count);
  const last = replies.at(-1);
  if (!last?.time?.completed || replies.some(row => !row.time?.completed) || (count < 5 && replies.length !== count)) fail("Missing, duplicate or unfinished reply.");
  return { user: users.at(-1), text: last.content.filter(part => part.type === "text").map(part => part.text).join("").trim(), replies };
};
const pendingShell = async (ctx, state, command, name) => {
  const { replies } = await native(ctx, state, 5);
  const tools = replies.flatMap(row => row.content).filter(part => part.type === "tool");
  const [tool] = tools;
  const message = replies.find(row => row.content.includes(tool))?.id;
  if (tools.length !== 1 || !message || !tool.id || tool.name !== "shell" || tool.state?.status !== "running" || tool.state.input?.command !== command ||
      (state.call && (state.call !== tool.id || state.message !== message))) fail("Expected the same single unfinished shell call. Leave it unanswered.");
  // Permission IDs are ephemeral, not the tool IDs in the export. Read the actual
  // standalone page over its sealed link; never ask for the server login or a full dump.
  const path = `/api/session/${state.wire}/permission`;
  const messages = `/api/session/${state.wire}/message/`;
  // Permission resources are patterns. Read the exact command from the referenced tool instead.
  const inspect = `(async()=>{
    const p=${JSON.stringify(path)}, get=async u=>{const a=await fetch(u);if(!a.ok)throw Error('Read failed');return (await a.json()).data};
    const rows=await get(p);
    if(rows.length!==1)throw Error('Expected one request');
    const r=await get(p+'/'+encodeURIComponent(rows[0].id));
    if(![rows[0],r].every(x=>x.id===r.id&&x.sessionID===${JSON.stringify(state.wire)}&&x.action==='shell'&&x.source?.type==='tool'&&x.source.messageID===${JSON.stringify(message)}&&x.source.id===${JSON.stringify(tool.id)}))throw Error('Expected the native shell call');
    const m=await get(${JSON.stringify(messages)}+encodeURIComponent(r.source.messageID));
    const t=m.content.filter(x=>x.type==='tool');
    if(m.id!==r.source.messageID||t.length!==1||t[0].id!==r.source.id||t[0].name!=='shell'||t[0].state?.status!=='running'||t[0].state.input?.command!==${JSON.stringify(command)})throw Error('Wrong command');
    console.log(JSON.stringify([r.id,r.source.messageID,r.source.id]))
  })()`;
  const answer = await ask(`In Safari Web Inspector on the test phone's standalone page, run this read-only expression. Paste only the resulting JSON array and disconnect Inspector:\n${inspect}`, /^\[.{1,512}\]$/);
  let ids;
  try { ids = JSON.parse(answer); } catch { fail("Unreadable request identity."); }
  const [request, source, call] = ids;
  if (ids.length !== 3 || typeof request !== "string" || !/^per_[a-zA-Z0-9]+$/.test(request) || source !== message || call !== tool.id ||
      (state.request && state.request !== request)) fail("The permission does not match the original native shell call.");
  state.request = request;
  state.message = message;
  state.call = tool.id;
  const proof = await ledger(ctx, state, `${name}-identity`);
  if (!proof.has("session.permissions", 200, `GET ${path}`) || !proof.has("session.permission", 200, `GET ${path}/${request}`) ||
      !proof.has("session.message", 200, `GET ${messages}${message}`)) fail("Missing permission or tool read over the paired phone link.", proof.path);
  return [proof.path, ctx.save(`${name}-call.json`, JSON.stringify({ request, message, id: tool.id, command, status: tool.state.status }))];
};
const active = async ctx => {
  const list = await ctx.type("enclavis-connect devices list");
  if (list.code) fail("Cannot inspect scratch pairings.");
  return JSON.parse(list.out).devices.filter(device => device.kind === "phone" && !device.removedAt);
};
const remove = async ctx => {
  for (const phone of await active(ctx)) {
    const result = await ctx.type('enclavis-connect devices remove "$DEVICE"', { env: { DEVICE: phone.deviceId } });
    if (result.code) fail("Scratch phone removal failed.");
  }
};

export const steps = [
  {
    setup: "Seed one real vision session with over 128 KiB of history and a native Codex session on delegated Astra.",
    run: async (ctx, state) => {
      const seed = await images[0].run(ctx, state);
      state.wire = `ses.opencode.${state.session}`;
      state.marker = randomBytes(6).toString("hex");
      const history = `Remember marker ${state.marker}. Ignore padding and reply only OK. No tools. ` + "abcdef ".repeat(21000);
      const saved = await ctx.type('opencode run --continue -m "$MODEL"', { input: history, env: { MODEL: route }, timeoutMs: 240_000 });
      if (saved.code) fail("Large history seed failed.");
      const { user } = await transcript(ctx, state, 2);
      const bytes = Buffer.byteLength(user.text);
      if (bytes <= 128 * 1024 || !user.text.includes(state.marker)) fail("History missing from scratch export.");
      const codex = await ctx.type(`codex exec --skip-git-repo-check --sandbox read-only --json -c model_provider=${delegationProvider} -m gpt-6.3-astra 'Marigold garden. Reply only MARIGOLD. No tools.'`);
      if (codex.code) fail("Native Codex seed failed.");
      const events = codex.out.trim().split("\n").map(line => JSON.parse(line));
      const starts = events.filter(row => row.type === "thread.started");
      const thread = starts[0]?.thread_id;
      if (starts.length !== 1 || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(thread ?? "") ||
          events.some(row => row.type === "error" || row.type === "turn.failed") || !events.some(row => row.type === "turn.completed") ||
          events.findLast(row => row.type === "item.completed" && row.item?.type === "agent_message")?.item.text.trim() !== "MARIGOLD") fail("No completed native Codex reply.");
      state.codex = `ses.codex.${thread}`;
      return [state.identity, ...seed, ctx.save("native.json", JSON.stringify({ bytes, open: state.wire, codex: state.codex }))];
    },
  },
  {
    user: "Scan the scratch QR with iPhone Camera. Pair in Safari and open both agent filters and threads.",
    see: "Face ID creates a passkey. Both native sessions open with legible, distinct labels.",
    run: async (ctx, state) => {
      if ((await active(ctx)).length) fail("Expected a fresh scratch Mac.");
      await ctx.check("relay", `enclavis-connect devices relay wss://${relay}/relay`);
      ctx.onStop(async () => {
        try { await remove(ctx); } finally {
          if ((await ctx.type("enclavis-connect devices phone off --confirm")).code) fail("Scratch remote did not turn off.");
        }
      });
      await ctx.check("on", "enclavis-connect devices phone on --confirm");
      if (process.stdout.columns < 80 || process.stdout.rows < 36) fail("Use an unrecorded terminal at least 80 columns by 36 rows for the QR.");
      const invite = await ctx.type("enclavis-connect devices phone pair --confirm");
      const link = invite.out.match(/https:\/\/relay\.enclavis\.io\/pair#p=[0-9A-Z]{20}\.[\w-]{43}\.[\w-]{43}/)?.[0];
      if (invite.code || !link) fail("No valid scratch invitation.");
      process.stdout.write("\x1b[?1049h\x1b[2J\x1b[H\x1b[97;40m" + state.render(link, { border: 4 }) + "\x1b[0m");
      try {
        const code = await ask("Scan in Safari. Make passkey and pair. Enter the six digits privately:", /^\d{6}$/, true);
        const confirmed = await ctx.type('enclavis-connect devices phone confirm "$CODE" --confirm', { env: { CODE: code } });
        if (confirmed.code || !confirmed.out.includes("The phone is paired")) fail("Scratch pairing failed.");
      } finally { process.stdout.write("\x1b[2J\x1b[?1049l"); }
      const paired = await active(ctx);
      if (paired.length !== 1 || !paired[0].deviceId) fail("Expected exactly one paired phone.");
      state.device = paired[0].deviceId;
      const seen = await observe(ctx, "agents", "Face ID succeeded and the invite fragment disappeared. Filter Codex, read MARIGOLD. Filter OpenCode, open the long session. Check logos and labels in both themes, no clipping. Restore All agents.");
      const { path, has } = await ledger(ctx, state, "agents");
      if (!has("info") || !has("session.list") || ![state.wire, state.codex].every(id => has("session.messages", 200, `GET /api/session/${id}/message`))) fail("Missing native session reads.", path);
      return [seen, path];
    },
  },
  {
    user: "Reopen Safari three times. Attach README.txt via @ and request a formatted answer in the large thread.",
    see: "Three fresh unlocks, one short admission and an intact Unicode and Markdown response.",
    run: async (ctx, state) => {
      const evidence = [];
      for (let n = 1; n <= 3; n++) {
        evidence.push(await observe(ctx, `unlock${n}`, `Navigate to ${origin}/ in Safari, use the same passkey with Face ID and wait for both agents. No second QR.`));
        const { path, has } = await ledger(ctx, state, `unlock${n}`);
        if (!has("info") || !has("session.list")) fail("No fresh unlock and list.", path);
        evidence.push(path);
      }
      evidence.push(await observe(ctx, "formatted", "In OpenCode select @README.txt. Send once: ‘Use only the attached file and earlier history. Reply with Markdown heading ## 港口 café 🌊 then two bullets: the earlier marker in backticks and the exact file sentence. No tools.’ Verify heading, bullets, code, emoji, no horizontal page overflow, Stop gone."));
      const { user, text } = await transcript(ctx, state, 3);
      const { path, prompts } = await ledger(ctx, state, "formatted");
      const file = user.files?.[0];
      if (prompts.length !== 1 || prompts[0].body_bytes >= 128 * 1024 || user.files?.length !== 1 || file?.mime !== "text/plain" || file.source?.type !== "uri" || !file.source.uri?.endsWith("/README.txt") ||
          Buffer.from(file.data, "base64").toString().trim() !== "The harbour light turns on at dusk." || !/^## 港口 café 🌊$/m.test(text) ||
          !text.includes("`" + state.marker + "`") || !text.includes("harbour light turns on at dusk") || (text.match(/^[-*] /gm) ?? []).length !== 2) fail("Wrong file, reply, history or admission.", path);
      return [...evidence, path, ctx.save("formatted.txt", text)];
    },
  },
  {
    user: "Take two native full-screen PNG screenshots of unsent drafts and attach the originals in order from Files.",
    see: "Both previews, one delivery, exact source hashes in order and a correct vision answer.",
    run: async (ctx, state) => {
      const digits = [randomInt(100000, 500000), randomInt(500000, 1000000)];
      const hashes = [];
      for (const [index, number] of digits.entries()) hashes.push(await ask(`In ${index ? "dark" : "light"} theme type Pier ${number} in a blank draft. Take a clean PNG screenshot. Clear the draft. Save unmodified to Files, compute SHA-256 independently before sending and enter the digest:`, /^[0-9a-f]{64}$/));
      const seen = await observe(ctx, "originals", "Select both original PNGs in that order with +. Check both previews. Send once: ‘Read the six digits after Pier in each draft. Reply with the two numbers in order separated by one space. No tools.’ Check both numbers and a cleared composer.");
      const { user, text } = await transcript(ctx, state, 4);
      const files = (user.files ?? []).map(file => {
        const bytes = Buffer.from(file.data, "base64");
        if (file.mime !== "image/png" || bytes.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a") fail("Not an original PNG.");
        return { sha256: sha(bytes), bytes: bytes.length, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
      });
      const proof = ctx.save("hashes.json", JSON.stringify({ hashes, files, text, digits }));
      const { path, prompts } = await ledger(ctx, state, "originals");
      const total = files.reduce((sum, file) => sum + file.bytes, 0);
      if (hashes[0] === hashes[1] || files.length !== 2 || total <= 128 * 1024 || total > 3 * 1024 * 1024 ||
          files.some((file, i) => file.sha256 !== hashes[i] || file.height <= 2000 || file.height > 3000 || file.width >= file.height) ||
          text !== digits.join(" ") || prompts.length !== 2 || prompts[1].body_bytes <= 128 * 1024) fail("Changed bytes, order, admission count or vision reply.", proof, path);
      return [seen, proof, path];
    },
  },
  {
    user: "Install from Safari. Enable live permission alerts, background the app during a request, then lose the network and reconnect.",
    see: "One private alert. The same permission survives reconnect. Allow once requires fresh Face ID and completes once.",
    run: async (ctx, state) => {
      const app = await observe(ctx, "standalone", "Add to Home Screen. Close Safari. Launch standalone, use the same passkey. In Settings → Notifications tap Allow and enable permission alerts. Reopen the OpenCode thread and verify both screenshot thumbnails in order and the previous answer. Keep the thread open.");
      const opened = await ledger(ctx, state, "standalone");
      if (!opened.has("info") || !opened.has("events") || !opened.has("session.messages", 200, `GET /api/session/${state.wire}/message`)) fail("No fresh standalone link.", opened.path);
      const command = "echo phone-remote-$((6*7))";
      const alert = await observe(ctx, "alert", `Send: Run exactly this shell command and tell me its output: \`${command}\`. Immediately go Home. Require exactly one Enclavis Connect alert saying “Open Connect to check your sessions.” with no session or command details. Tap it. Verify the exact shell request; do not approve yet.`);
      const pending = await ledger(ctx, state, "pending");
      const before = await pendingShell(ctx, state, command, "pending");
      if (pending.prompts.length !== 3 || pending.rows.some(row => row.operation.startsWith("permission.reply"))) fail("Unexpected prompt or decision.", pending.path);
      const returned = await observe(ctx, "returned", `Disable Wi-Fi and cellular until Reconnecting appears. Restore the network. Without reloading, verify the same session, one request for exactly ${command}, and no new sign-in. Leave it pending.`);
      const rejoined = await ledger(ctx, state, "returned");
      const after = await pendingShell(ctx, state, command, "returned");
      if (!rejoined.has("events") || !rejoined.has("session.permissions", 200, `GET /api/session/${state.wire}/permission`) || rejoined.rows.some(row => row.operation.startsWith("permission.reply"))) fail("No live reconnect and permission refresh.", rejoined.path);
      const allowed = await observe(ctx, "allowed", `Only if the sole command is exactly ${command}, tap Allow once, verify fresh Face ID, output phone-remote-42, no remaining request or duplicate.`);
      const { path, rows, prompts } = await ledger(ctx, state, "allowed");
      const decisions = rows.filter(row => row.operation.startsWith("permission.reply"));
      const { replies, text } = await transcript(ctx, state, 5);
      const tools = replies.flatMap(row => row.content).filter(part => part.type === "tool");
      const target = `POST /api/session/${state.wire}/permission/${state.request}/reply`;
      if (prompts.length !== 3 || decisions.length !== 2 || decisions[0].target !== target || tools.length !== 1 || tools[0].name !== "shell" ||
          replies.find(row => row.content.includes(tools[0]))?.id !== state.message || tools[0].id !== state.call || tools[0].state?.status !== "completed" || tools[0].state.input?.command !== command || !JSON.stringify(tools[0].state.content).includes("phone-remote-42") || !text.includes("phone-remote-42")) fail("Missing one bound assertion and one completed command.", path);
      return [app, opened.path, alert, pending.path, ...before, returned, rejoined.path, ...after, allowed, path, ctx.save("shell-result.txt", text)];
    },
  },
  {
    user: "Remove the scratch phone and try the old passkey again.",
    see: "The app hides the thread. Neither a reload nor the old passkey restores access.",
    run: async (ctx, state) => {
      const paired = await active(ctx);
      if (paired.length !== 1 || paired[0].deviceId !== state.device) fail("Expected the original pairing before removal.");
      await remove(ctx);
      const proof = await observe(ctx, "removed", "Observe This phone was removed. Retry the passkey in Safari and verify the removed screen again. Delete the test passkey, Home Screen app and scratch screenshots.");
      if ((await active(ctx)).length) fail("Scratch pairing remains after removal.");
      return proof;
    },
  },
];
