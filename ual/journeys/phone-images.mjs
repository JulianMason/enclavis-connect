import { createHash } from "node:crypto";
import { lstatSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { seedSession, steps as remote } from "./phone-remote.mjs";
import { delegationProvider } from "../lib/delegation.mjs";
import { pause, phoneSteps, stopShown, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
export { beforeStart } from "./phone-live-reconnect.mjs";

export const title = "Phone: paste two PNGs and text, lose admission, deliver once";
export const needs = ["opencode"];
const model = "gpt-6.3-astra";
const route = `${delegationProvider}/${model}`;
const question = "Compare these two harbour pictures. Reply only with the boat count as a digit and sail colour for each picture, in image order, separated by a semicolon. No tools.";
const compares = text => /\b1\s+red\s*;\s*2\s+blue\b/i.test(text);

// The page simulates losing an accepted response. Only the scratch Mac and native
// export can establish what ran. This does not interrupt the link or restart Connect.
const paste = async (session, question, route, tall) => {
  const editor = document.activeElement;
  if (!editor?.matches('[data-component=composer-editor][contenteditable=true]') || !editor.innerText.includes(question)) return;
  const clipboardData = new DataTransfer();
  const images = [];
  for (const name of ["east.png", "west.png"]) {
    const canvas = document.createElement("canvas");
    canvas.width = 800;
    canvas.height = 480;
    const context = canvas.getContext("2d");
    // Independent waves across the full width keep PNG compression from shrinking a repeated tile below 128 KiB.
    const pixels = context.createImageData(canvas.width, 160);
    for (let i = 0; i < pixels.data.length; i += 65536) crypto.getRandomValues(pixels.data.subarray(i, i + 65536));
    for (let i = 3; i < pixels.data.length; i += 4) pixels.data[i] = 255;
    const first = images.length === 0;
    context.fillStyle = '#a3dcff'; context.fillRect(0, 0, 800, 480);
    context.fillStyle = '#ffd04a'; context.beginPath(); context.arc(705, 75, 45, 0, Math.PI * 2); context.fill();
    context.putImageData(pixels, 0, 320);
    context.fillStyle = 'rgba(0,100,160,0.91)'; context.fillRect(0, 320, 800, 160);
    context.fillStyle = '#704830'; context.fillRect(0, 305, 160, 40);
    context.fillStyle = 'white'; context.fillRect(40, 120, 64, 185);
    context.fillStyle = '#334455'; context.fillRect(30, 110, 84, 20);
    for (const x of first ? [450] : [300, 610]) {
      context.fillStyle = '#263443'; context.fillRect(x, 130, 6, 210);
      context.fill(new Path2D(`M${x-115} 337 h230 l-40 50 h-150 Z`));
      context.fillStyle = first ? '#f22020' : '#1233dd';
      context.fill(new Path2D(`M${x+9} 130 l130 187 h-130 Z`));
    }
    const picture = tall && first ? document.createElement('canvas') : canvas;
    if (picture !== canvas) {
      picture.width = 1290;
      picture.height = 2796;
      const portrait = picture.getContext('2d');
      portrait.fillStyle = '#a3dcff';
      portrait.fillRect(0, 0, picture.width, picture.height);
      portrait.drawImage(canvas, 245, 1158);
    }
    const blob = await new Promise((resolve) => picture.toBlob(resolve, "image/png"));
    const digest = await crypto.subtle.digest("SHA-256", await blob.arrayBuffer());
    images.push({ name, width: picture.width, height: picture.height, bytes: blob.size, sha256: new Uint8Array(digest).toHex() });
    clipboardData.items.add(new File([blob], name, { type: blob.type }));
  }
  const trace = window.__phone.admission = { attempts: [], sentHashes: [], bodies: [] };
  const request = Request.prototype.text;
  Request.prototype.text = async function () {
    const raw = await request.call(this);
    const path = new URL(this.url).pathname;
    if (this.method === "POST" && /^\/api\/session\/[^/]+\/prompt$/.test(path)) {
      const { id, metadata, files, text } = JSON.parse(raw);
      trace.attempts.push(id);
      const selected = metadata?.model;
      trace.model = `${selected?.providerID}/${selected?.modelID ?? selected?.id}`;
      if (path !== `/api/session/${session}/prompt` || trace.model !== route || !text?.includes(question) ||
          !id || id !== trace.attempts[0] || trace.attempts.length > 2 ||
          files?.length !== 2 || !files.every(file => file.uri?.startsWith("data:image/png;base64,"))) {
        trace.blocked = true;
        throw new Error("Unexpected phone session, model or image payload.");
      }
      const hashes = await Promise.all(files.map(async file => {
        const bytes = Uint8Array.fromBase64(file.uri.split(",")[1]);
        return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
      }));
      trace.sentHashes.push(hashes);
      if (hashes.some((hash, i) => hash !== images[i].sha256)) {
        trace.blocked = true;
        throw new Error("The composer changed an image before sending.");
      }
      // This short caption must fit without relay-fetch stripping presentation metadata.
      const bytes = new TextEncoder().encode(raw);
      const sha256 = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)).toHex();
      if (bytes.length > 128 * 1024 + Math.min(files[0].uri.length + files[1].uri.length, 4 * 1024 * 1024) ||
          (trace.bodies.length && trace.bodies[0].sha256 !== sha256)) {
        trace.blocked = true;
        throw new Error("Expected an unchanged prompt body on both attempts.");
      }
      trace.bodies.push({ bytes: bytes.length, sha256 });
    }
    return raw;
  };
  const NativeResponse = Response;
  window.Response = class extends NativeResponse {
    constructor(body, init) {
      super(body, init);
      if (!trace.attempts.length || !(body instanceof ReadableStream) || this.status !== 200 || !this.headers.get("content-type")?.includes("application/json")) return;
      // The link resolves its promise with a streamed Response. Hold only JSON
      // responses until we can identify the exact accepted message on a clone.
      this.then = (resolve, reject) => {
        delete this.then;
        this.clone().json().then((answer) => {
          const data = answer?.data;
          if (data?.sessionID !== session || data.type !== "user" || data.id !== trace.attempts[0] || !data.payload?.text?.includes(question)) return resolve(this);
          if (trace.lost) {
            window.Response = NativeResponse;
            trace.recovered = data.id;
            return resolve(this);
          }
          trace.lost = data.id;
          reject(new TypeError("UAL: admission response lost"));
        }, reject);
      };
    }
  };
  const event = new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true });
  if (!editor.dispatchEvent(event)) return images;
};

const digest = (url) => {
  if (!/^data:image\/(?:png|jpeg|webp);base64,/.test(url)) fail("Expected inline image bytes.");
  return createHash("sha256").update(Buffer.from(url.split(",")[1], "base64")).digest("hex");
};

// The seed is a CLI turn. No phone prompt should exist before Send. Include all
// devices and targets so a second dispatch cannot be hidden by the query.
const ledger = async ctx => {
  ctx.checkIsolation();
  const DB = join(ctx.data, "connect.sqlite");
  if (ctx.data !== join(ctx.dir, "data") || !lstatSync(DB).isFile()) fail("Expected a regular scratch database.");
  // One pairing plus seven expected rows, with room to detect overflow.
  const result = await ctx.type(`sqlite3 -readonly -json "$DB" "
    SELECT 0 AS seq, device_id, NULL AS operation, NULL AS stage, NULL AS target, NULL AS status, NULL AS body_bytes, NULL AS body_sha256
      FROM paired_devices WHERE kind='phone' AND removed_at IS NULL
    UNION ALL
    SELECT seq,device_id,operation,stage,target,status,body_bytes,body_sha256 FROM phone_actions
      WHERE operation LIKE 'session.prompt%' OR operation LIKE 'prompt.%'
    ORDER BY seq LIMIT 9"`, { env: { DB } });
  if (result.code) fail("Cannot read the scratch prompt ledger.");
  const [phone, ...rows] = JSON.parse(result.out || "[]");
  if (phone?.seq !== 0 || !phone.device_id || rows.some(row => row.seq <= 0 || row.device_id !== phone.device_id)) fail("Expected one active scratch phone and only its prompt rows.");
  return { device: phone.device_id, rows: rows.map(({ device_id, ...row }) => row) };
};

const witness = async (ctx, { device, session }, trace) => {
  const current = await ledger(ctx);
  if (current.device !== device) fail("The scratch phone changed after Send.");
  const wire = `ses.opencode.${session}`;
  const key = createHash("sha256").update(JSON.stringify([device, wire, trace.lost])).digest("hex");
  const target = `POST /api/session/${wire}/prompt`;
  // The page rejects only after receiving the first full 200. Recovery has
  // one answered marker, not a second admission or a recovery asked row.
  const expected = [
    ["session.prompt.guarded", "asked", target, null],
    ["prompt.admission", "asked", key, null],
    ["prompt.admission", "answered", key, 200],
    ["session.prompt.guarded", "answered", target, 200],
    ["session.prompt.guarded", "asked", target, null],
    ["prompt.recovery", "answered", key, 200],
    ["session.prompt.guarded", "answered", target, 200],
  ];
  const { rows } = current;
  const path = ctx.save("image-ledger.json", JSON.stringify({ loss: "simulated after receipt", wire, id: trace.lost, key, rows }, null, 2));
  if (rows.length !== expected.length || trace.bodies.length !== 2 || rows.some((row, i) => {
    const [operation, stage, target, status] = expected[i];
    return !Number.isSafeInteger(row.seq) || row.seq <= (rows[i - 1]?.seq ?? 0) || row.operation !== operation ||
      row.stage !== stage || row.target !== target || row.status !== status || row.body_bytes <= 128 * 1024 ||
      !/^[a-f0-9]{64}$/.test(row.body_sha256) || trace.bodies.some(body => body.bytes !== row.body_bytes || body.sha256 !== row.body_sha256);
  })) fail("Expected two identical wire requests, one successful admission and one receipt recovery (restart308).", path);
  return path;
};

const native = async (ctx, { session }) => {
  const file = join(ctx.dir, "session-export.json");
  const command = "opencode session export --standalone";
  try {
    const result = await ctx.type(`${command} "$SESSION" > "$EXPORT_FILE"`, { env: { SESSION: session, EXPORT_FILE: file } });
    if (result.code) fail("Could not export the scratch session.");
    const saved = JSON.parse(readFileSync(file, "utf8"));
    if (saved.info.id !== session) fail("Wrong scratch session export.");
    return saved;
  } finally { rmSync(file, { force: true }); }
};

const turns = messages => messages.filter(row => row.type === "user" || row.type === "assistant");
const routeOf = ref => ref && `${ref.providerID}/${ref.id ?? ref.modelID}`;
const facts = messages => messages.map(({ type, id, model }) => ({ type, id, model: routeOf(model) }));

export const seedStep = (model, route = `${delegationProvider}/${model}`) => ({
    setup: `Seed one scratch OpenCode session using only ${route}.`,
    run: async (ctx, state) => {
      const seeded = await seedSession(ctx, route, (held) => {
        const provider = held.provider?.[delegationProvider];
        const card = provider?.models?.[model];
        if (!card) fail(`Missing scratch provider configuration for ${route}.`);
        // Keep the runner's file-backed delegation. Only this model may receive the pasted images.
        const vision = { ...card, attachment: true, modalities: { input: ["text", "image"], output: ["text"] } };
        return { ...held, enabled_providers: [delegationProvider], provider: { [delegationProvider]: { ...provider, models: { [model]: vision } } } };
      });
      const list = await ctx.check("seed-id", "opencode session list --format json");
      const sessions = JSON.parse(list.out);
      if (sessions.length !== 1 || !/^ses_[a-zA-Z0-9]+$/.test(sessions[0].id)) fail("Expected one scratch session.", list.path);
      state.session = sessions[0].id;
      return [seeded, list.path];
    },
  });

export const steps = [
  seedStep(model),
  ...remote.slice(1, phoneSteps.length + 3),
  {
    user: "Types a question, pastes two PNGs together and taps Send once.",
    see: "Both attachments appear. The composer retries the lost success with the same ID and leaves no duplicate draft.",
    run: async (ctx, state) => {
      const { browser } = state;
      // Until the mobile model drawer replaces its loading chip, paste can take the path-upload branch.
      const ready = () => browser.evaluate(`document.querySelector('[data-action=composer-model][data-control-type=drawer] bdi:last-of-type')?.textContent === ${JSON.stringify(model)}`);
      for (let i = 0; i < 100 && !await ready(); i++) await pause(300);
      if (!await ready()) fail(`The composer did not load ${route}.`, await browser.shot("missing-vision-model"));
      const seed = await native(ctx, state);
      const initial = turns(seed.messages);
      if (initial.map(row => row.type).join() !== "user,assistant" || initial[1].error || !initial[1].time?.completed) fail("Expected one completed native seed turn before Send.");
      state.seed = facts(seed.messages);
      await tap(browser, "[data-component=composer-editor][contenteditable=true]");
      await browser.send("Input.insertText", { text: question });
      const images = await browser.evaluate(`(${paste})("ses.opencode.${state.session}", ${JSON.stringify(question)}, ${JSON.stringify(route)}, ${process.env.UAL_PHONE_TALL === '1'})`);
      if (images?.length !== 2 || images[0].bytes + images[1].bytes <= 128 * 1024 || images[0].sha256 === images[1].sha256) fail("Expected two distinct pasted PNGs over 128 KiB combined.", await browser.shot("paste-failed"));
      state.images = images;
      const previews = () => browser.evaluate(`[...document.querySelectorAll('[data-slot=composer-attachment] img')].filter(img => img.naturalWidth > 0).length`);
      for (let i = 0; i < 50 && await previews() !== 2; i++) await pause(100);
      if (await previews() !== 2) fail("Both previews did not appear.", await browser.shot("missing-images"));
      const preview = await browser.shot("pasted-images");
      const before = await ledger(ctx);
      if (before.rows.length) fail("Expected no scratch phone prompts before Send.");
      state.device = before.device;
      await browser.click("Send");
      for (let i = 0; i < 600; i++) {
        await pause(300);
        const trace = await browser.evaluate("__phone.admission");
        if (trace.blocked || trace.attempts.length > 2) fail("Unexpected phone prompt or extra send.", ctx.save("admission.json", JSON.stringify(trace)));
        if (!trace.lost || trace.recovered !== trace.lost || trace.attempts.length < 2 || await stopShown(browser)) continue;
        const shown = await browser.text();
        if (!shown.includes(question) || !compares(shown.split(question).at(-1))) continue;
        // Match the editor's isEditorDomBlank: line breaks and zero-width spaces are caret placeholders.
        if (!await browser.evaluate(`(() => {
          const editor = document.querySelector('[data-component=composer-editor][contenteditable=true]');
          return !!editor && !editor.querySelector('[data-mention]') && !/[^\\n\\u200b]/.test(editor.textContent) && !document.querySelector('[data-slot=composer-attachment]');
        })()`)) continue;
        return [preview, await browser.shot("images-delivered")];
      }
      fail("No clean recovery after lost admission.", ctx.save("admission.json", JSON.stringify(await browser.evaluate("__phone.admission"))), await browser.shot("image-recovery"));
    },
  },
  {
    user: "Checks the scratch phone ledger, native session export and both image hashes.",
    see: `One admission, one receipt recovery and one new image turn with a completed comparison from ${route}.`,
    run: async (ctx, state) => {
      const { browser, images, seed } = state;
      const saved = await native(ctx, state);
      const trace = await browser.evaluate("__phone.admission");
      const ledgerPath = await witness(ctx, state, trace);
      const messages = turns(saved.messages);
      const [, , turn, reply] = messages;
      const text = row => row?.text ?? row?.content?.filter(part => part.type === "text").map(part => part.text).join(" ") ?? "";
      const stored = (turn?.files ?? []).map(file => digest(`data:${file.mime};base64,${file.data}`));
      const sessionModel = routeOf(saved.info.model);
      const exported = facts(saved.messages);
      const storedTypes = turn?.files?.map(file => file.mime);
      const proof = ctx.save("image-delivery.json", JSON.stringify({ session: saved.info.id, sessionModel, trace, images, stored, storedTypes, seed, exported }, null, 2));
      if (trace.sentHashes.length !== 2 || trace.sentHashes.some(hashes => hashes.length !== images.length || hashes.some((hash, i) => hash !== images[i].sha256))) fail("Expected both original PNGs on each send.", proof);
      if (trace.blocked || !trace.lost || trace.recovered !== trace.lost || trace.attempts.length !== 2 || trace.attempts.some(id => id !== trace.lost)) fail("Expected one same-ID retry.", proof);
      if (JSON.stringify(exported.slice(0, seed.length)) !== JSON.stringify(seed) || messages.map(row => row.type).join() !== "user,assistant,user,assistant" || turn.id !== trace.lost || messages[0].id === turn.id || !text(turn).includes(question)) fail("Expected the seed and exactly one delivered image turn.", proof);
      // A duplicate native selection can be visible even when OpenCode deduplicates the user ID.
      const added = saved.messages.slice(seed.length);
      if (added.some(row => row.error || row.content?.some(part => part.type === "tool") ||
          !["user", "assistant", "agent-switched", "model-switched", "idle"].includes(row.type)) ||
          added.filter(row => row.type === "idle").length > 1) fail("Unexpected native activity during receipt recovery.", proof, ledgerPath);
      for (const kind of ["agent-switched", "model-switched"]) {
        const switches = added.filter(row => row.type === kind);
        if (switches.length > 1 || (switches.length && added.indexOf(switches[0]) > added.indexOf(turn))) fail(`Repeated or late native ${kind}.`, proof, ledgerPath);
      }
      if (trace.model !== route || (sessionModel && sessionModel !== route) || exported.some(row => (row.type === "assistant" || row.type === "model-switched" || row.model) && row.model !== route)) fail(`Expected only ${route} in the export.`, proof);
      if (stored.length !== images.length || stored.some((hash, i) => hash !== images[i].sha256 || storedTypes[i] !== "image/png")) fail("Missing, changed or duplicated PNGs.", proof);
      if (reply.error || !reply.time?.completed || !compares(text(reply))) fail("Expected one completed comparison of both pictures.", proof);
      return [proof, ledgerPath];
    },
  },
];
