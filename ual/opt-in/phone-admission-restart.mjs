// Deliberately outside ual/journeys. Runner: explicitly map this one name, require
// packaged isolation, and call preflight(state) before mkdir, packaging or scratch().
// Never add it to `all`. No fallbacks, automatic runs or retries of this journey.
import { createHash, randomBytes, randomInt } from 'node:crypto';
import { createReadStream, lstatSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { isAbsolute, join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isDeepStrictEqual } from 'node:util';
import { seedStep } from '../journeys/phone-images.mjs';
import { prepareDelegatedOpenCode } from '../journeys/phone-live-reconnect.mjs';
import { delegationProvider } from '../lib/delegation.mjs';
import { dist, pause, phoneSteps, relay, stopShown, tap } from '../lib/phone.mjs';
import { fail, repo } from '../lib/scratch.mjs';

export const title = 'Paired phone: lose a screenshot receipt, restart Connect, recover once';
export const needs = ['opencode'];
const name = 'phone-admission-restart';
const model = 'gpt-6-luna';
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const origin = `https://${relay}`;
const text = 'Read the six digits after Pier in this screenshot’s draft. Reply only with those digits. No tools.';
const editor = '[data-component=composer-editor][contenteditable=true]';

const checkDaemon = async file => {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  if (hash.digest('hex') !== process.env.UAL_SIDECAR_SHA256) fail('Unexpected daemon package.');
};

export const preflight = async state => {
  const [selected, flag, root] = process.argv.slice(2);
  const env = process.env;
  if (process.argv[1] !== join(repo, 'ual/run.mjs') || process.argv.length !== 5 || selected !== name ||
      flag !== '--dir' || !isAbsolute(root) || process.platform !== 'darwin' || env.UAL_PHONE_ADMISSION_RESTART !== '1' ||
      env.UAL_ZEN_MODEL || env.UAL_DELEGATION_MODEL !== model || !env.UAL_DELEGATION_FILE?.startsWith('/') ||
      !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(env.UAL_DELEGATION_URL ?? '') || !URL.canParse(env.UAL_DELEGATION_URL) ||
      !env.UAL_OPENCODE?.startsWith('/') || !/^phoneual\.[0-9a-f]{32}$/.test(env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE ?? '') ||
      !/^[0-9a-f]{64}$/.test(env.UAL_SIDECAR_SHA256 ?? '') || !env.UAL_PHONE_ASSETS) fail('Missing isolated phone restart opt-in or approved inputs.');
  await checkDaemon(join(repo, 'artifacts/connectd-macos-arm64'));
  const approved = JSON.parse(env.UAL_PHONE_ASSETS);
  const entry = readFileSync(join(dist, 'index.html'), 'utf8').match(/src="\/?(_assets\/index-[\w-]+\.js)"/)?.[1];
  if (!entry) fail('No built phone entry.');
  const assets = {};
  for (const file of ['index.html', entry, 'sw.js', 'phone-alerts.js']) {
    assets[file] = sha(readFileSync(join(dist, file)));
    if (assets[file] !== approved[file]) fail('Unapproved phone build.');
  }
  state.approved = { dir: join(root, name), daemon: env.UAL_SIDECAR_SHA256, assets };
};

export const beforeStart = async (ctx, state) => {
  if (state.approved?.dir !== ctx.dir || !ctx.delegatedModels || ctx.daemonPid) fail('Missing preflight or fresh scratch.');
  ctx.checkIsolation();
  await checkDaemon(ctx.env.ENCLAVIS_CONNECT_SIDECAR);
  await prepareDelegatedOpenCode(ctx, model); // Pinned OpenCode 2.5.1, private service, delegated gpt-6-luna.
};

// Keep the invitation and matching code out of command logs, screenshots and reports.
const pair = async (ctx, state) => {
  const { browser, session } = state;
  ctx.checkIsolation();
  await ctx.check('relay', `enclavis-connect devices relay wss://${relay}/relay`);
  await ctx.check('phone-on', 'enclavis-connect devices phone on --confirm');
  const invite = await ctx.type('enclavis-connect devices phone pair --confirm');
  const link = invite.out.match(/https:\/\/relay\.enclavis\.io\/pair#p=[0-9A-Z]{20}\.[\w-]{43}\.[\w-]{43}/)?.[0];
  if (invite.code || !link) fail('Missing scratch invitation.');
  await browser.go(link);
  await browser.click('Make passkey and pair');
  let code;
  for (let i = 0; i < 200 && !code; i++) {
    await pause(250);
    code = await browser.evaluate(`!location.hash && document.querySelector('[data-slot=enclavis-pair-code]')?.innerText.trim()`);
  }
  if (!/^\d{6}$/.test(code ?? '')) fail('No scratch pairing code.');
  // The pairing socket already exists. Watch the page's subsequent relay dials,
  // never the local DevTools socket. Keep no headers, frame data or route keys.
  const sockets = state.sockets = new Map();
  browser.on('Network.webSocketCreated', ({ requestId, url }) => {
    if (url === `wss://${relay}/relay`) sockets.set(requestId, 'connecting');
  });
  browser.on('Network.webSocketHandshakeResponseReceived', ({ requestId, response }) => {
    if (sockets.has(requestId) && response.status === 101) sockets.set(requestId, 'open');
  });
  browser.on('Network.webSocketClosed', ({ requestId }) => { sockets.delete(requestId); });
  await browser.send('Network.enable');
  const confirmed = await ctx.type('enclavis-connect devices phone confirm "$CODE" --confirm', { env: { CODE: code } });
  if (confirmed.code || !confirmed.out.includes('The phone is paired')) fail('Pairing failed.');
  // 0017-phone-layout replaces the segmented buttons with a native select.
  const picker = 'select[data-slot=enclavis-harness-filter][aria-label="Agent"]';
  const ready = () => browser.evaluate(`!!document.querySelector('${picker}:enabled option[value=opencode]')`);
  for (let i = 0; i < 200 && !await ready(); i++) await pause(300);
  if (!await browser.evaluate(`(() => {
    const select = document.querySelector('${picker}');
    if (!select?.getClientRects().length || select.disabled) return false;
    select.value = 'opencode';
    return select.value === 'opencode' && select.dispatchEvent(new Event('change', { bubbles: true })) &&
      localStorage.getItem('enclavis.harness') === 'opencode';
  })()`)) fail('OpenCode filter did not apply.');
  await tap(browser, `[data-slot=enclavis-harness-logo][data-harness=opencode][data-session="ses.opencode.${session}"]`, { timeoutMs: 60_000 });
  await browser.see('Say hello in one short sentence.');
};

const screenshot = async (browser, digits) => {
  await tap(browser, editor);
  await browser.send('Input.insertText', { text: `Pier ${digits}` });
  await pause(400);
  if (!await browser.evaluate(`location.origin === '${origin}' && !location.hash && !document.querySelector('[data-component=connect-server]') &&
      document.querySelector('${editor}').innerText.trim() === 'Pier ${digits}'`)) fail('Unexpected scratch draft.');
  const { data } = await browser.send('Page.captureScreenshot', { format: 'png' });
  await browser.evaluate(`getSelection().selectAllChildren(document.querySelector('${editor}'))`);
  for (const type of ['keyDown', 'keyUp']) await browser.send('Input.dispatchKeyEvent', { type, key: 'Backspace', code: 'Backspace', windowsVirtualKeyCode: 8 });
  if (!await browser.evaluate(`document.querySelector('${editor}').innerText.trim() === ''`) || !data || Buffer.byteLength(data, 'base64') > 3 * 1024 * 1024) fail('Invalid screenshot or uncleared draft.');
  return data;
};

// One read-only snapshot, all devices and prompt targets. Open afresh across restart.
const ledger = (ctx, state, admitted, extras = []) => {
  ctx.checkIsolation();
  const file = join(ctx.data, 'connect.sqlite');
  const stat = lstatSync(file);
  if (ctx.data !== join(ctx.dir, 'data') || realpathSync(file) !== file || !stat.isFile() || stat.nlink !== 1 || stat.uid !== process.getuid()) fail('Wrong scratch ledger.');
  const identity = `${stat.dev}:${stat.ino}`;
  state.database ??= identity;
  if (state.database !== identity) fail('Scratch ledger replaced.');
  const db = new DatabaseSync(file, { readOnly: true, timeout: 500 });
  try {
    db.exec('BEGIN');
    const phones = db.prepare("SELECT device_id FROM paired_devices WHERE kind='phone' AND removed_at IS NULL").all();
    if (phones.length !== 1 || !phones[0].device_id) fail('Expected exactly one scratch phone.');
    state.device ??= phones[0].device_id;
    if (phones[0].device_id !== state.device) fail('Scratch pairing changed.');
    const rows = db.prepare(`SELECT seq,device_id,operation,stage,target,status,body_bytes,body_sha256 FROM phone_actions
      WHERE operation LIKE 'session.prompt%' OR operation LIKE 'prompt.%' OR target LIKE 'POST /api/session/%/prompt'
      ORDER BY seq LIMIT 12`).all();
    const key = sha(JSON.stringify([state.device, state.wire, state.id]));
    const target = `POST ${state.path}`;
    // A dropped caller suppresses the ordinary wire answer, never the image
    // admission marker. Freeze which prefix we saw before permitting recovery.
    const answered = ['session.prompt.guarded', 'answered', target, 200];
    const expected = [
      ['session.prompt.guarded', 'asked', target, null], ['prompt.admission', 'asked', key, null],
      ['prompt.admission', 'answered', key, 200],
    ];
    if (admitted?.length !== 3) expected.push(answered);
    if (admitted) expected.push(expected[0], ['prompt.recovery', 'answered', key, 200], answered);
    const want = [...expected.map(row => [...row, state.bytes, state.digest]), ...extras.map(e => [...e.row, e.bytes, e.digest])];
    if (rows.some((r, i) => r.device_id !== state.device || !Number.isSafeInteger(r.seq) || r.seq <= (rows[i - 1]?.seq ?? 0) ||
        !isDeepStrictEqual([r.operation, r.stage, r.target, r.status, r.body_bytes, r.body_sha256], want[i]))) fail('Unexpected prompt ledger. Stop without another send.');
    return rows.map(({ device_id, ...row }) => row);
  } finally { db.close(); }
};

const liveSocket = sockets => {
  const [id] = sockets.keys();
  if (!id || sockets.size !== 1 || sockets.get(id) !== 'open') fail('Expected one established phone relay socket.');
  return id;
};

const phone = async (ctx, { browser, wire, sockets }) => {
  const socket = liveSocket(sockets);
  const seen = await browser.evaluate(`(async () => {
    if (!navigator.onLine || location.origin !== '${origin}' || window.__phone.blocked.length) return;
    const info = await fetch('/api/info');
    const session = await fetch('/api/session/${wire}');
    if (info.status !== 200 || session.status !== 200) return;
    return { pid: (await info.json()).pid, wire: (await session.json()).data.id, document: performance.timeOrigin };
  })()`);
  if (!Number.isSafeInteger(seen?.pid) || seen.pid <= 0 || seen.pid !== ctx.daemonPid || seen.wire !== wire || !seen.document || liveSocket(sockets) !== socket) fail('Wrong phone, session or daemon.');
  return { ...seen, socket };
};

// gate.tsx installs relayFetch on this paired document. Call it directly, as in
// phone-long-return: the composer would immediately retry before we can restart.
// No fetch, Response, stream or socket replacements. Only a rejected fetch counts.
const post = (browser, path, body, documentStart) => browser.evaluate(`(async () => {
  if (performance.timeOrigin !== ${documentStart} || !navigator.onLine || location.origin !== '${origin}' ||
      window.__phone.blocked.length || document.querySelector('[data-component=connect-server]')) return;
  const body = ${JSON.stringify(body)};
  let response;
  try { response = await fetch(${JSON.stringify(path)}, { method: 'POST', headers: { 'content-type': 'application/json' }, body }); }
  catch (error) {
    return { offline: !navigator.onLine, disconnected: error.name === 'Error' && error.message === 'Your Mac is not reachable. Check that it is awake and that Connect is running on it.' };
  }
  if (response.status !== 200) {
    let code;
    try { code = (await response.json())?.error?.code; } catch {}
    return { status: response.status, code };
  }
  const { data } = await response.json();
  const sent = JSON.parse(body);
  return { status: response.status, id: data.id, wire: data.sessionID, match: data.type === 'user' && data.payload.text === sent.text &&
    data.payload.files.length === 0 && JSON.stringify(data.payload.metadata) === JSON.stringify(sent.metadata) };
})()`);

const native = async (ctx, { session }) => {
  ctx.checkIsolation();
  const file = join(ctx.dir, 'restart-export.json');
  try {
    const result = await ctx.type('opencode session export --standalone "$ID" > "$FILE"', { env: { ID: session, FILE: file }, timeoutMs: 10_000 });
    if (result.code) fail('Native scratch export failed.');
    const { info, messages } = JSON.parse(readFileSync(file, 'utf8'));
    const onRoute = ref => ref?.providerID === delegationProvider && ref.id === model;
    if (info.id !== session || (info.model && !onRoute(info.model)) || messages.some(row => !row.id || row.error || row.retry ||
        (row.type === 'idle' && row.outcome !== 'succeeded') || row.content?.some(part => part.type === 'tool') ||
        ((row.model || row.type === 'assistant' || row.type === 'model-switched') && !onRoute(row.model)))) {
      ctx.save('native-rejected.json', JSON.stringify(messages.map(row => ({ type: row.type, id: row.id, error: row.error?.type, retry: !!row.retry, outcome: row.outcome, onRoute: row.model ? onRoute(row.model) : null, completed: !!row.time?.completed }))));
      fail('Unexpected native session, activity or model.');
    }
    return messages;
  } finally { rmSync(file, { force: true }); }
};

// Bounded acceptance of the one native skill-guidance notice, immediately before the screenshot user. Never logged.
const skillNotice = (row, user) => {
  const meta = row?.metadata;
  const delta = meta?.instructionDelta;
  const gap = user?.time?.created - row?.time?.created;
  return row?.type === 'system' && meta?.notice === 'instructions' &&
    isDeepStrictEqual(meta.instructionSources, ['core/skill-guidance']) &&
    !!delta && typeof delta === 'object' && isDeepStrictEqual(Object.keys(delta), ['core/skill-guidance']) &&
    typeof delta['core/skill-guidance'] === 'string' && delta['core/skill-guidance'].length === 64 &&
    Number.isSafeInteger(row.time?.created) && Number.isSafeInteger(user.time?.created) && gap >= 0 && gap <= 1000;
};

const delivered = (messages, seed, id, data, agent) => {
  const added = messages.slice(seed.length);
  const at = added.findIndex(row => row.type === 'user');
  const user = added[at];
  const selections = added.slice(0, at - 1);
  if (!isDeepStrictEqual(messages.slice(0, seed.length), seed) || at < 1 || !skillNotice(added[at - 1], user) || user.id !== id || user.text !== text ||
      user.files?.length !== 1 || user.files[0].mime !== 'image/png' || user.files[0].data !== data ||
      new Set(selections.map(row => row.type)).size !== selections.length ||
      selections.some(row => row.type !== 'model-switched' && !(row.type === 'agent-switched' && row.agent === agent)) ||
      !['user', 'user,assistant', 'user,assistant,idle'].includes(added.slice(at).map(row => row.type).join())) fail('Missing, changed or repeated native effect.');
  return added;
};

export const steps = [
  seedStep(model), phoneSteps[0], // Luna vision seed and built touch phone only. No simulated loss step.
  { setup: 'Pair one scratch phone and open the seeded thread.', run: pair },
  {
    user: 'Send a real screenshot. Disconnect at the committed claim, wait for Mac admission, then restart scratch Connect.',
    see: 'A rejected phone fetch, a new daemon PID, one identical recovery and one native image turn.',
    run: async (ctx, state) => {
      const { browser, session, sockets } = state;
      const seed = await native(ctx, state);
      const initial = seed.filter(row => ['user', 'assistant'].includes(row.type));
      const agent = initial[1]?.agent;
      if (initial.map(row => row.type).join() !== 'user,assistant' || !initial[1].time?.completed || seed.at(-1)?.type !== 'idle' || typeof agent !== 'string' || !agent) fail('Missing completed seed.');
      const digits = String(randomInt(100000, 1000000));
      const data = await screenshot(browser, digits);
      const wire = `ses.opencode.${session}`;
      const path = `/api/session/${wire}/prompt`;
      const id = `msg_${((BigInt(Date.now()) << 12n) & 0xffffffffffffn).toString(16).padStart(12, '0')}${randomBytes(7).toString('hex')}PhoneV2`;
      const body = JSON.stringify({ id, text, metadata: { agent, model: { providerID: delegationProvider, modelID: model } }, files: [{ name: 'pier.png', uri: `data:image/png;base64,${data}` }] });
      Object.assign(state, { wire, path, id, digest: sha(body), bytes: Buffer.byteLength(body) });
      const first = await phone(ctx, state);
      if (ledger(ctx, state).length) fail('Expected a fresh prompt ledger.');
      // CDP stays on loopback. The page's offline handler ends its sealed link;
      // the command returning is not evidence that the relay socket closed.
      const network = offline => browser.send('Network.emulateNetworkConditions', { offline, latency: 0, downloadThroughput: -1, uploadThroughput: -1 });
      let settled = false;
      const pending = post(browser, path, body, first.document).then(value => { settled = true; return value; }, () => { settled = true; });
      // phone-wire dispatches images independently of the caller after the
      // durable claim. Waiting for the wire answer here races the receipt.
      let claimed;
      for (const end = performance.now() + 20_000; !settled && performance.now() < end; await pause(3)) {
        const rows = ledger(ctx, state);
        if (rows.length >= 2) { claimed = rows; break; }
      }
      if (!claimed || settled || liveSocket(sockets) !== first.socket) fail('No pending claim on the original link. No retry.');
      const cut = performance.now();
      const inWindow = () => performance.now() - cut < 28_000;
      let loss, admitted, stopExport;
      try {
        await network(true);
        loss = await pending;
        if (!loss?.offline || !loss.disconnected) fail('No confirmed phone transport loss. No retry.');
        while (inWindow()) {
          const rows = ledger(ctx, state);
          if (!isDeepStrictEqual(rows.slice(0, claimed.length), claimed)) fail('Admission claim changed.');
          if (rows.length >= 3 && !sockets.size && (await browser.text()).includes('Reconnecting to your Mac')) {
            admitted = rows;
            break;
          }
          await pause(50);
        }
        if (!admitted || sockets.size || !inWindow() || ctx.daemonPid !== first.pid ||
            !isDeepStrictEqual(ledger(ctx, state), admitted)) fail('Missing durable success or relay closure. No retry.');
        let settledTurn;
        while (inWindow() && !settledTurn) {
          const full = await native(ctx, state);
          const added = delivered(full, seed, id, data, agent);
          const tail = added.slice(added.findIndex(row => row.type === 'user'));
          if (tail.map(row => row.type).join() === 'user,assistant,idle' && tail[1].time?.completed && tail[1].finish === 'stop' && tail[1].agent === agent) {
            settledTurn = added;
            stopExport = full;
          } else await pause(250);
        }
        if (!settledTurn || !stopExport || !inWindow() || !isDeepStrictEqual(ledger(ctx, state), admitted)) fail('Native turn not settled before restart. No retry.');
        ctx.save('before-restart.json', JSON.stringify({ first, loss, rowsAtCut: claimed.length, closed: first.socket, admitted, nativeBefore: settledTurn.map(({ type, id }) => ({ type, id })) }));
        await ctx.stopConnect({ graceful: true });
        if (!isDeepStrictEqual(ledger(ctx, state), admitted)) fail('Admission changed at shutdown.');
        await checkDaemon(ctx.env.ENCLAVIS_CONNECT_SIDECAR);
        await ctx.start();
        if (!ctx.daemonPid || first.pid === ctx.daemonPid || sockets.size || !inWindow()) fail('No timely isolated restart.');
      } finally { await network(false); }
      while (inWindow() && (!sockets.size || (await browser.text()).includes('Reconnecting to your Mac'))) await pause(150);
      if (!inWindow()) fail('Phone recovery window expired.');
      const second = await phone(ctx, state);
      if (second.document !== first.document || second.pid === first.pid || second.socket === first.socket) fail('Phone reloaded or old link still answering.');
      const restartedExport = await native(ctx, state);
      if (!isDeepStrictEqual(restartedExport, stopExport)) fail('Native export changed across restart. No retry.');
      const before = delivered(restartedExport, seed, id, data, agent);
      const prefix = before.slice(0, before.findIndex(row => row.type === 'user') + 1);
      if (!isDeepStrictEqual(ledger(ctx, state), admitted) || !inWindow() || ctx.daemonPid !== second.pid || liveSocket(sockets) !== second.socket) fail('Uncertain recovery. No retry.');
      const elapsedMs = performance.now() - cut;
      const receipt = await post(browser, path, body, first.document);
      if (receipt?.status !== 200 || !receipt.match || receipt.id !== id || receipt.wire !== wire) fail('No matching recovery receipt. Do not resend.');
      const recovered = ledger(ctx, state, admitted);
      if (recovered.length !== admitted.length + 3 || !isDeepStrictEqual(recovered.slice(0, admitted.length), admitted)) fail('Missing single durable recovery.');
      const { daemon, assets } = state.approved;
      const proof = ctx.save('restart.json', JSON.stringify({ daemon, assets, first, loss, second, elapsedMs, receipt, recovered }, null, 2));
      const shown = () => browser.evaluate(`[...document.querySelectorAll('[data-component=text-part] [data-slot=text-part-body]')].at(-1)?.innerText.trim() === '${digits}'`);
      for (const until = performance.now() + 180_000; performance.now() < until; await pause(400)) {
        if (await shown() && !await stopShown(browser)) break;
      }
      const after = delivered(await native(ctx, state), seed, id, data, agent);
      const [reply, idle] = after.slice(prefix.length);
      if (!isDeepStrictEqual(after.slice(0, prefix.length), prefix) || before.some((row, i) => row.id !== after[i]?.id) ||
          idle?.type !== 'idle' || !reply?.time?.completed || reply.agent !== agent || reply.finish !== 'stop' ||
          reply.content.filter(part => part.type === 'text').map(part => part.text).join('').trim() !== digits ||
          !await shown() || await stopShown(browser) || !isDeepStrictEqual(await phone(ctx, state), second) ||
          !isDeepStrictEqual(ledger(ctx, state, admitted), recovered)) fail('Unconfirmed or repeated native activity.', proof);
      // Duplicate-prevention evidence: only after confirmed recovery and final native checks. Each probe sent exactly once; any mismatch aborts.
      const settledExport = await native(ctx, state);
      if (!isDeepStrictEqual(delivered(settledExport, seed, id, data, agent), after)) fail('Native export moved before duplicate probes.', proof);
      const changed = JSON.stringify({ ...JSON.parse(body), text: `${text} (changed)` });
      const probes = [
        { name: 'cached', path, body, audited: false },
        { name: 'first-dot', path: `/api/session/ses%2Eopencode.${session}/prompt`, body, audited: true },
        { name: 'both-dots', path: `/api/session/ses%2Eopencode%2E${session}/prompt`, body: changed, audited: true },
      ];
      const extras = [];
      const counts = [];
      let prior = recovered;
      for (const probe of probes) {
        const refusal = await post(browser, probe.path, probe.body, first.document);
        if (refusal?.status !== 409 || refusal.code !== (probe.audited ? 'phone_conflict' : undefined)) fail(`Duplicate probe ${probe.name} did not match the expected refusal. No retry.`, proof);
        if (probe.audited) {
          const raw = `POST ${probe.path}`;
          const hashes = { bytes: Buffer.byteLength(probe.body), digest: sha(probe.body) };
          extras.push({ row: ['session.prompt.guarded', 'asked', raw, null], ...hashes }, { row: ['session.prompt.guarded', 'answered', raw, 409], ...hashes });
        }
        const rows = ledger(ctx, state, admitted, extras);
        if (rows.length !== recovered.length + extras.length || !isDeepStrictEqual(rows.slice(0, prior.length), prior) ||
            !isDeepStrictEqual(await native(ctx, state), settledExport) || !isDeepStrictEqual(await phone(ctx, state), second)) fail(`Duplicate probe ${probe.name} changed state. Stop.`, proof);
        prior = rows;
        counts.push({ probe: probe.name, status: refusal.status, code: refusal.code, ledgerRows: rows.length, addedRows: rows.length - recovered.length, nativeRows: settledExport.length });
      }
      const duplicate = ctx.save('duplicate.json', JSON.stringify({ wire, counts, refusals: prior.slice(recovered.length) }, null, 2));
      const facts = rows => rows.map(({ type, id }) => ({ type, id }));
      return [proof, duplicate, ctx.save('native.json', JSON.stringify({ session, id, agent, model, image: sha(Buffer.from(data, 'base64')), before: facts(before), after: facts(after), digits }))];
    },
  },
];
