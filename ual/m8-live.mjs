// Parent-only entry point. No automatic packaging, fixture provider, delegation, or owner profile.
// Run on a disposable OS login. The external operator alone supplies account state and sends prompts.
import { createHash, randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { userInfo } from "node:os";
import { setTimeout as pause } from "node:timers/promises";
import { fileURLToPath } from "node:url";

const user = userInfo();
const live = join(user.homedir, "m8");
const root = dirname(dirname(fileURLToPath(import.meta.url)));
const [mode, daemonHash, runtimeHash, manifestHash] = process.argv.slice(2);
const requireState = (ok, message) => { if (!ok) throw new Error(message); };
const digest = path => createHash("sha256").update(readFileSync(path)).digest("hex");
const sample = "Suggest three ways to make a meeting shorter. Use one sentence each.";
let interrupted = false;
const interrupt = () => { interrupted = true; };
const privateDir = path => {
  const stat = lstatSync(path);
  requireState(realpathSync(path) === path && stat.isDirectory() && stat.uid === process.getuid() && !(stat.mode & 0o077), "Not a private scratch directory.");
};
const guard = () => {
  requireState(["discovery", "hosted", "failed", "first", "pick", "expired", "models", "plan", "provider", "retry"].includes(mode) && process.argv.length === 6 &&
    process.env.M8_SLOT === `parent-isolated-${mode}` && process.env.M8_DISPOSABLE_OS === "yes", "Requires a parent slot and disposable OS login.");
  requireState(!Object.keys(process.env).some(key => !["M8_SLOT", "M8_DISPOSABLE_OS", "PATH", "LANG", "HOME", "TMPDIR"].includes(key)), "Use a clean environment.");
  requireState(process.platform === "darwin" && process.arch === "arm64" && process.geteuid() === process.getuid() && /^m8ual[0-9]+$/.test(user.username) && user.homedir === join("/Users", user.username) && process.env.HOME === user.homedir, "Requires a disposable M8 OS account.");
  requireState(root === join(live, "candidate") && realpathSync(root) === root && process.cwd() === root && process.getuid() !== 0, "Use the isolated candidate under the lane.");
  requireState(process.env.TMPDIR === join(live, "tmp"), "Require private TMPDIR.");
  for (const dir of [live, root, process.env.TMPDIR, join(live, "bin")]) privateDir(dir);
  requireState(!readdirSync(process.env.TMPDIR).length && !process.execArgv.length, "Require empty temporary directory and direct invocation.");
  requireState(process.version === `v${JSON.parse(readFileSync(join(root, "sources/runtime-pins.json"))).node.version}`, "Use pinned Node.");
  requireState(process.env.PATH === `${live}/bin:/usr/bin:/bin` && process.execPath === `${live}/bin/node`, "Use a private, pinned tool directory.");
  requireState(mode === 'discovery' || process.stdin.isTTY, 'Use an attended terminal.');
  for (const name of ["node", "codex", "opencode"]) {
    const file = join(live, "bin", name);
    const stat = lstatSync(file);
    requireState(realpathSync(file) === file && stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && !(stat.mode & 0o022) && (stat.mode & 0o100), "Use private executable copies.");
  }
  for (const [name, hash] of [["connectd-macos-arm64", daemonHash], ["conductor-runtime.cjs", runtimeHash], ["conductor-runtime-manifest.json", manifestHash]]) {
    const file = join(root, "artifacts", name);
    requireState(/^[0-9a-f]{64}$/.test(hash) && realpathSync(file) === file && lstatSync(file).isFile() && digest(file) === hash, "Missing or mismatched package receipt.");
  }
  requireState(spawnSync('/usr/bin/codesign', ['--verify', '--strict', join(root, 'artifacts/connectd-macos-arm64')], { stdio: 'ignore', timeout: 10_000 }).status === 0, 'Unverified daemon.');
};

// The operator prefixes one disposable Codex stream with this run's nonce and
// the hash of the argument passed to exec. Never read session history.
const checkAnswer = (path, since, header, call) => {
  const file = lstatSync(path);
  requireState(file.isFile() && file.nlink === 1 && file.uid === process.getuid() && (file.mode & 0o777) === 0o600 &&
    file.birthtimeMs >= since && file.size > 0 && file.size <= 1_000_000 && realpathSync(path) === path, "Invalid response receipt.");
  const [request, ...stream] = readFileSync(path, "utf8").trimEnd().split("\n");
  requireState(request === header, "Input receipt does not match this run and displayed prompt.");
  const events = stream.map(line => JSON.parse(line));
  const items = events.slice(2, -1);
  const messages = items.filter(e => e.type === "item.completed" && e.item?.type === "agent_message");
  const answer = messages[0]?.item.text?.trim();
  const end = events.at(-1);
  requireState(events[0]?.type === "thread.started" && typeof events[0].thread_id === "string" && events[0].thread_id.trim() &&
    events[1]?.type === "turn.started" && end?.type === "turn.completed" && items.at(-1) === messages[0] &&
    items.every(e => ["item.started", "item.updated", "item.completed"].includes(e.type) && ["agent_message", "reasoning"].includes(e.item?.type)) &&
    file.mtimeMs >= Date.parse(call.occurredAt) && file.mtimeMs <= Date.now() &&
    end.usage?.output_tokens === call.tokens.output.value && end.usage?.input_tokens === call.tokens.input.value &&
    messages.length === 1 && answer && !answer.includes(sample) && /\b(meetings?|agenda|attendees?|participants?|timebox|minutes?)\b/i.test(answer), "No meeting advice in the completed reply.");
  const sentences = new Intl.Segmenter("en", { granularity: "sentence" });
  const lines = answer.replace(/^\s*(?:[-*•]|\d+[.)])\s+/gm, "").replaceAll("**", "");
  const ideas = Array.from(sentences.segment(lines), ({ segment }) => segment.toLowerCase().match(/[a-z]+/g)?.join(" ")).filter(Boolean);
  requireState(ideas.length === 3 && new Set(ideas).size === 3 && ideas.every(line => line.split(" ").length >= 4), "Expected three distinct suggestions.");
  return createHash("sha256").update(answer).digest("hex");
};

// Account and usage screens can contain private labels. Do not use browser.see/click here:
// those helpers automatically persist the whole page on a timeout.
const until = async (why, read, ms = 30_000) => {
  const end = Date.now() + ms;
  do {
    const value = await read();
    if (value) return value;
    await pause(500);
  } while (Date.now() < end);
  throw new Error(why);
};
async function observe(ctx, openBrowser, { trackBrowser, exposeApps }, record) {
  const status = async () => {
    const result = await ctx.type(`exec "$CONNECT" control product.status query '{}'`, { timeoutMs: 10_000 });
    requireState(result.code === 0, "Scratch status unavailable.");
    let read;
    try { read = JSON.parse(result.out); } catch { throw new Error("Malformed scratch status."); }
    ctx.verifyStatus(read);
    return read;
  };
  const initial = await status();
  const empty = initial.product;
  requireState(empty.enclavisAccount.state === "signed_out" && !empty.connections.models.length && !empty.connections.harnessSignIns?.length &&
    !empty.connections.toolSources.length && !empty.enclavisConnections.models.length && !empty.enclavisConnections.toolSources.length &&
    !empty.agentAccess.agents.some(a => a.attached || a.generation || a.lastGeneration) && empty.usage.status === "empty", "Not a fresh scratch installation.");
  record("fresh", { unused: true, attached: 0 });
  if (mode !== "retry") console.log(`Prepare ${mode} externally in ${ctx.dir} only. Waiting up to ten minutes.`);
  const hosted = mode === "hosted" || mode === "failed";
  const certified = p => p.agentAccess.agents.filter(a => a.attachmentKind === "certified_agent" && a.attached);
  const waiting = p => certified(p).filter(a => a.enclavisModels === "waiting");
  const eligible = a => a.attachmentId && a.generation > 0 && a.modelCapable && !a.detecting && !a.needsRepair && !a.needsDetach && !a.configurationPending && a.installed && a.certified && a.supported;
  const ready = a => eligible(a) && a.modelAttached === true && !a.enclavisModels;
  const usable = provider => provider?.authorityId === "local" && provider.enabled && provider.detail?.health === "ready" &&
    provider.detail.eligibility?.status === "eligible" && !provider.detail.lastCheckFailed && !provider.detail.borrowedFrom?.problem &&
    provider.detail.endpoint === "https://api.openai.com/v1" && provider.detail.models.some(m => m.enabled);
  const prepared = await until("External setup missing.", async () => {
    const read = await status();
    const p = read.product;
    if (read.paused || p.daemon.status !== "healthy" || p.usage.status !== "empty" || p.agentAccess.agents.some(a => a.detecting)) return;
    if (hosted) {
      const account = p.enclavisAccount;
      const refusal = account.channel?.refusal;
      if (account.state === "ready" && account.principal && Number.isSafeInteger(account.sessionGeneration) && account.deployment === "https://api.enclavis.io" && account.signInOrigin === "https://beta.enclavis.io" &&
          !p.connections.models.length && p.enclavisConnections.models.length && waiting(p).length === (mode === "failed" ? 1 : 2) &&
          certified(p).length === waiting(p).length && refusal?.code === "hosted_grant_required" && waiting(p).every(a => eligible(a) && a.modelAttached === false && refusal.attachmentIds.includes(a.attachmentId))) return read;
    } else if (p.enclavisAccount.state === "signed_out") {
      if (mode === "retry" && !p.connections.models.length && !p.connections.harnessSignIns?.length && !p.connections.toolSources.length && !p.agentAccess.agents.some(a => a.attached || a.lastGeneration)) return read;
      if (mode === "pick" && certified(p).length === 1 && certified(p)[0].toolsAttached && p.agentAccess.agents.filter(a => a.attached).length === 1 &&
          p.connections.toolSources.length === 1 && p.connections.toolSources.some(s => s.authorityId === 'local' && s.label === 'M8 access' && s.enabled && s.detail?.health === "ready" && s.detail.operations.some(op => op.sourceMinimum === "allow"))) return read;
      if (mode === "expired" && !certified(p).length && !p.connections.models.length && p.connections.harnessSignIns?.some(s => s.expired && s.source === "codex" && s.provider === "OpenAI Codex")) return read;
      if (mode === "plan" && !certified(p).length && !p.connections.models.length && p.connections.harnessSignIns?.length === 1 &&
          p.connections.harnessSignIns.some(s => !s.expired && s.ticked && s.source === "codex" && s.provider === "OpenAI Codex")) return read;
      const [provider] = p.connections.models;
      if (p.connections.models.length !== 1 || !provider.detail?.models.length || provider.detail.endpoint !== "https://api.openai.com/v1") return;
      if (mode === "models" && !certified(p).length && provider.detail.models.every(m => m.enabled === false)) return read;
      if (mode === "provider" && usable(provider) && !p.connections.harnessSignIns?.length && !p.connections.toolSources.length &&
          !p.agentAccess.agents.some(a => a.attached || a.lastGeneration || a.attachmentKind === 'certified_agent' && a.installed)) return read;
      if (mode === "first" && usable(provider) && !p.connections.toolSources.length && !p.connections.harnessSignIns?.length &&
          !p.agentAccess.agents.some(a => a.attached || a.generation || a.lastGeneration) && ["codex", "opencode"].every(id =>
            p.agentAccess.agents.some(a => a.agentId === id && a.attachmentKind === "certified_agent" && a.installed && a.certified && a.supported && a.modelCapable))) return read;
    }
  }, 600_000);
  const before = prepared.product;
  const b = await openBrowser(ctx, { mockKeychain: false, noLoginImport: true, headless: !["first", "pick", "retry"].includes(mode) });
  trackBrowser(ctx, b);
  const openHome = async () => {
    const link = await ctx.type('exec "$CONNECT" link', { timeoutMs: 15_000 });
    requireState(!link.code && link.out.trim().startsWith(`${prepared.browser.origin}/#ticket=`) && /^http:\/\/127\.0\.0\.1:\d+\/#ticket=[\w-]{43}$/.test(link.out.trim()), "No scratch window.");
    await b.go(link.out.trim());
    requireState(await b.evaluate("location.origin") === prepared.browser.origin, "Wrong browser origin.");
  };
  await openHome();
  await b.send('Page.bringToFront');
  const see = expression => until("Expected window state missing.", () => b.evaluate(expression));
  const visiblePress = `(event, button) => {
    if (!event.isTrusted || document.visibilityState !== 'visible' || !button.isConnected || button.disabled || button.getAttribute('aria-disabled') === 'true') return false;
    const box = button.getBoundingClientRect();
    return box.width > 0 && box.height > 0 && button.contains(document.elementFromPoint(box.x + box.width/2, box.y + box.height/2));
  }`;
  // Observe an operator's press on the actual sheet, then its busy state. No input values or page text leave Chrome.
  const observePress = async (label, busy, condition, instruction) => {
    const armed = await b.evaluate(`(() => {
      const button = document.querySelector('.sheet button.cta');
      if (button?.innerText.trim() !== ${JSON.stringify(label)} || !(${condition})) return false;
      window.m8Pressed = false;
      button.addEventListener('click', event => {
        if (!(${visiblePress})(event, button) || button.innerText.trim() !== ${JSON.stringify(label)} || !(${condition})) return;
        const observer = new MutationObserver(() => {
          if (button.disabled && button.getAttribute('aria-busy') === 'true' && button.innerText.trim() === ${JSON.stringify(busy)}) {
            window.m8Pressed = true; observer.disconnect();
          }
        });
        observer.observe(button, {subtree:true, childList:true, attributes:true, characterData:true});
      }, {capture:true, once:true});
      return true;
    })()`);
    requireState(armed, 'Expected review sheet missing.');
    console.log(instruction);
    await until('No operator press and progress observed.', () => b.evaluate('window.m8Pressed === true'), 360_000);
  };
  const press = async (selector, word) => {
    const point = await until("Expected control missing.", () => b.evaluate(`(() => {
      const found = [...document.querySelectorAll(${JSON.stringify(selector)})].filter(n => n.getClientRects().length && !n.disabled && n.getAttribute('aria-disabled') !== 'true' &&
        (n.innerText.trim().split('\\n').some(t => t.trim() === ${JSON.stringify(word)}) || [...n.querySelectorAll(':scope > span, :scope > b')].some(child => child.innerText === ${JSON.stringify(word)})));
      if (found.length !== 1) return;
      const n = found[0]; n.scrollIntoView({block:'center',behavior:'instant'});
      const box = n.getBoundingClientRect(), x = box.x + box.width/2, y = box.y + box.height/2;
      if (n.contains(document.elementFromPoint(x,y))) return {x,y};
    })()`));
    for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await b.send("Input.dispatchMouseEvent", { ...point, type, button: "left", clickCount: 1 });
  };
  const side = word => press(".side-item", word);
  const primary = word => press(".welcome-foot .main", word);
  const home = `!!document.querySelector('.home-page')`;
  // A Connect not linked to Enclavis first offers the link; this run uses Connect on its own.
  const footWords = `[...document.querySelectorAll('.welcome-foot button')].map(n => n.innerText.trim())`;
  await see(`${footWords}.some(Boolean) || !!document.querySelector('.home-page')`);
  if (await b.evaluate(`${footWords}.includes('Use Connect on its own')`)) await press(".welcome-foot button", "Use Connect on its own");
  const prompt = `document.querySelector('[aria-labelledby="first-prompt"]')`;
  const promptFor = a => `${prompt}?.innerText.includes(${JSON.stringify(`Start a new ${a.displayName} session`)}) && ${prompt}.querySelector('strong')?.innerText === ${JSON.stringify(sample)}`;
  if (hosted) {
    const pending = waiting(before);
    const stillWaiting = names => `document.querySelectorAll('.welcome .tile small').length >= ${names.length} &&
      JSON.stringify([...document.querySelectorAll('.welcome .tile')].filter(n => n.querySelector('small')?.innerText === 'Waiting for access').map(n => n.querySelector('b').innerText).sort()) === ${JSON.stringify(JSON.stringify(names.sort()))} && !${prompt}`;
    const guidance = `document.querySelector('#set-up-said')?.innerText.includes('In Account, choose Allow for ')`;
    await see(`${guidance} && ${stillWaiting(pending.map(a => a.displayName))}`);
    await b.go("about:blank");
    await openHome();
    await see(stillWaiting(pending.map(a => a.displayName)));
    await primary("Open Account");
    await see(`[...document.querySelectorAll('.acct button')].some(n => n.innerText === 'Allow')`);
    await side("Home");
    await press(".welcome-foot button", "Check access again");
    await see(`document.querySelector('#set-up-said')?.innerText.includes('Still waiting') && ${stillWaiting(pending.map(a => a.displayName))}`);
    await press(".welcome-foot button", "Skip for now");
    await see(`${home} && !${prompt} && document.querySelector('.home-page .banner')?.innerText.includes('Open Account')`);
    await press(".home-page .banner button", "Resume setup");
    await see(stillWaiting(pending.map(a => a.displayName)));
    record("roundtrip", { waiting: pending.length, noPrompt: true, resumed: true });
    const transition = async (count, failures) => until("No matching live grant transition.", async () => {
      const { product: p, paused } = await status();
      if (paused || p.daemon.status !== "healthy" || p.enclavisAccount.state !== "ready" || p.enclavisAccount.principal !== before.enclavisAccount.principal || p.enclavisAccount.sessionGeneration !== before.enclavisAccount.sessionGeneration ||
          p.enclavisAccount.signInOrigin !== before.enclavisAccount.signInOrigin || certified(p).length !== pending.length ||
          p.enclavisAccount.deployment !== before.enclavisAccount.deployment || p.connections.models.length || p.usage.status !== "empty") return;
      const same = pending.map(old => certified(p).find(a => a.agentId === old.agentId && a.attachmentId === old.attachmentId && a.generation === old.generation));
      if (same.every(a => a && eligible(a) && (ready(a) || a.modelAttached === false)) && same.filter(ready).length === count && !same.some(a => ready(a) && p.enclavisAccount.channel?.refusal?.attachmentIds.includes(a.attachmentId)) && same.filter(a => a.enclavisModels === "failed").length === failures &&
          same.filter(a => a.enclavisModels === "waiting").length === pending.length - count - failures) return same;
    }, 600_000);
    if (mode === "failed") {
      console.log("Waiting for a genuine failed post-Allow check on the test attachment.");
      const [failed] = await transition(0, 1);
      await see(`${home} && !${prompt} && document.querySelector('.attend')?.innerText.includes('could not reach your models')`);
      await press(".attend .act-row button", `Open ${failed.displayName}`);
      await see(`document.body.innerText.includes('The test after Allow failed')`);
      record("failed-check", { failed: 1, noPrompt: true, detail: true });
      console.log("Waiting for the same attachment to pass on a real reconnect.");
      await transition(1, 0);
      await side("Home");
      await see(`${home} && ${promptFor(failed)} && !document.querySelector('.attend')?.innerText.includes('could not reach your models')`);
      record("reconnected", { sameAttachment: true, ready: 1, matchedPrompt: true });
      return;
    }
    console.log("Waiting for only one test attachment to gain access externally.");
    const partial = await transition(1, 0);
    const other = partial.find(a => !ready(a));
    await see(`${stillWaiting([other.displayName])} && document.querySelector('#set-up-said')?.innerText.includes(${JSON.stringify(`Allow for ${other.displayName}.`)})`);
    await press(".welcome-foot button", "Skip for now");
    await see(`${home} && ${promptFor(partial.find(ready))} && document.querySelector('.home-page .banner')?.innerText.includes('Open Account')`);
    await press(".home-page .banner button", "Resume setup");
    await see(stillWaiting([other.displayName]));
    record("partial", { ready: 1, waiting: 1, matchedPrompt: true });
    console.log("Waiting for the remaining attachment externally.");
    const both = await transition(2, 0);
    await see(`${home} && (${both.map(promptFor).join(" || ")}) && !document.querySelector('.home-page .banner')?.innerText.includes('Review access')`);
    await press('[aria-labelledby="first-prompt"] button', "Dismiss");
    await see(`${home} && !${prompt}`);
    await b.go("about:blank");
    await openHome();
    await see(`${home} && !${prompt} && !document.querySelector('.welcome')`);
    record("confirmed", { ready: 2, waiting: 0, dismissedAfterReopen: true });
  } else if (mode === "first") {
    const [provider] = before.connections.models;
    const onlyCodex = `document.querySelector('.welcome-foot .main:not([aria-disabled=true])')?.innerText === 'Set up Codex' &&
      document.querySelector('.welcome-helper')?.innerText === '1 of 2 selected' &&
      document.querySelector('#setup-found + .tiles button[aria-pressed=true]:enabled b')?.innerText === 'Codex' &&
      document.querySelector('#setup-found + .tiles button[aria-pressed=false]:enabled b')?.innerText === 'OpenCode'`;
    await see(`document.querySelector('.welcome-foot .main')?.innerText === 'Set up all' && !${prompt}`);
    await press('.welcome .tile', 'OpenCode');
    await see(`${onlyCodex} && !${prompt}`);
    // Observe the real button and the subsequent product UI. Never dispatch the setup click.
    requireState(await b.evaluate(`(() => {
      const button = document.querySelector('.welcome-foot .main');
      const guide = document.querySelector('.welcome');
      const seen = window.m8Steps = [];
      button.addEventListener('click', event => {
        if (!(${visiblePress})(event, button) || !(${onlyCodex})) return;
        seen.push('selected');
        const observer = new MutationObserver(() => {
          if (seen.length === 1 && button.getAttribute('aria-busy') === 'true' && button.getAttribute('aria-disabled') === 'true' && button.innerText.includes('Setting up')) seen.push('running');
          const codex = [...guide.querySelectorAll('.tile')].find(n => n.querySelector('b')?.innerText === 'Codex');
          if (seen.length === 2 && !button.hasAttribute('aria-busy') && codex?.disabled && /^Attached( for models)?$/.test(codex.querySelector('small')?.innerText)) {
            seen.push('attached'); observer.disconnect();
          }
        });
        observer.observe(guide, {subtree:true, childList:true, attributes:true, characterData:true});
      }, { capture:true, once:true });
      return true;
    })()`), 'Cannot observe guided setup.');
    record('guided-choice', { beforeAttachments: 0, selected: 'Codex', omitted: 'OpenCode' });
    console.log('In the visible isolated guide, review the selection and press Set up Codex once. Wait for Home.');
    await until('No completed guided setup.', () => b.evaluate(`window.m8Steps?.join() === 'selected,running,attached' && ${home}`), 600_000);
    const after = await status();
    const p = after.product;
    const [current] = p.connections.models;
    const target = certified(p).find(a => a.agentId === 'codex' && ready(a));
    requireState(!after.paused && p.daemon.status === 'healthy' && p.enclavisAccount.state === 'signed_out' && p.usage.status === 'empty' &&
      target?.generation === 1 && target.lastGeneration === 1 && p.agentAccess.agents.every(a => a === target || !a.attached && !a.lastGeneration && !a.generation) &&
      p.connections.models.length === 1 && usable(current) && current.connectionId === provider.connectionId && current.generation === provider.generation &&
      !p.connections.toolSources.length, 'Unexpected attachment or provider after guided setup.');
    record('guided-attachment', { observedPress: true, progress: true, modelPassed: true, generation: target.generation, omittedUntouched: true });
    await see(`${home} && ${promptFor(target)} && ${prompt}.innerText.includes('Copy prompt') && !${prompt}.innerText.includes('Open ')`);
    await press('[aria-labelledby="first-prompt"] button', 'Copy prompt');
    await see(`${prompt}?.innerText.includes('Copied')`);
    requireState((await status()).product.usage.status === "empty", "Usage already present before the example.");
    const displayed = await b.evaluate(`${prompt}?.querySelector('strong')?.innerText`);
    requireState(displayed === sample, 'Displayed prompt changed.');
    const promptHash = createHash('sha256').update(displayed).digest('hex');
    const nonce = randomUUID();
    const header = JSON.stringify({ nonce, promptHash });
    record("first-prompt", { unused: true, matchedPrompt: true, copyReported: true, promptHash });
    const receipt = join(ctx.dir, "answer.jsonl");
    requireState(!existsSync(receipt), "Response receipt already exists.");
    const sentAfter = Date.now();
    console.log(`Use the HANDOVER first-prompt procedure once. Scratch: ${ctx.dir} Nonce: ${nonce}`);
    const matchingUsage = async () => {
      const { product: p, paused } = await status();
      const [current] = p.connections.models;
      if (paused || p.usage.status !== "ready" || p.daemon.status !== "healthy" || p.enclavisAccount.state !== "signed_out" ||
          p.connections.models.length !== 1 || !usable(current) || current.connectionId !== provider.connectionId || current.generation !== provider.generation ||
          certified(p).length !== 1 || !certified(p).some(a => ready(a) && a.agentId === target.agentId && a.attachmentId === target.attachmentId && a.generation === target.generation)) return;
      const { today, days30 } = p.usage.windows;
      if (!existsSync(receipt) || ![today, days30].every(({ totals, running, calls }) => totals.modelCalls === 1 && totals.toolCalls === 0 &&
          totals.succeeded === 1 && !totals.failed && !totals.effectUnknown && !totals.running && !running.length && calls.length === 1 &&
          calls[0].invocationId === today.calls[0].invocationId && calls[0].attempt === today.calls[0].attempt &&
          totals.inputTokens.value === today.calls[0].tokens.input.value && totals.outputTokens.value === today.calls[0].tokens.output.value)) return;
      return today.calls.find(c => c.kind === "model" && c.invocationId && !c.failure && c.agent.attachmentId === target.attachmentId &&
        Date.parse(c.occurredAt) >= sentAfter && c.connection.connectionId === provider.connectionId && c.connection.generation === provider.generation &&
        [provider, current].every(row => row.detail.models.some(m => m.enabled && m.operationKey === c.model.upstreamModelId)) &&
        c.terminalClass === "success" && c.lifecycle === "succeeded" && [c.tokens.input, c.tokens.output].every(t => t.provenance === "provider_reported" && Number.isSafeInteger(t.value) && t.value > 0));
    };
    const call = await until("No successful call through this attachment.", matchingUsage, 600_000);
    const answerHash = checkAnswer(receipt, sentAfter, header, call);
    await see(`${home} && !${prompt}`);
    await side("Usage");
    await see(`!!document.querySelector('.usage-bar') && !!document.querySelector('.usage-more')`);
    await press(".usage-more", "Details");
    await see(`(() => {
      const rows = document.querySelectorAll('#usage-details .rows.activity > li');
      if (rows.length !== 1) return false;
      rows[0].scrollIntoView({block:'center',behavior:'instant'});
      const box = rows[0].getBoundingClientRect();
      return box.width > 0 && box.height > 0 && rows[0].contains(document.elementFromPoint(box.x+box.width/2,box.y+box.height/2)) &&
        rows[0].querySelector('h4')?.innerText === ${JSON.stringify(call.model.upstreamModelId)} &&
        rows[0].querySelector('.named .s')?.innerText.includes(${JSON.stringify(` · ${call.agent.label} · ${call.connection.label}`)}) &&
        rows[0].querySelector('.end .state')?.innerText === 'Done';
    })()`);
    const final = await matchingUsage();
    requireState(final?.invocationId === call.invocationId && final.attempt === call.attempt && final.occurredAt === call.occurredAt &&
      checkAnswer(receipt, sentAfter, header, final) === answerHash, "Usage or answer changed during review.");
    record("first-response", { operatorInputHashMatched: true, sameAttachment: true, sameProvider: true, sameGenerations: true, enabledUpstream: true, terminal: call.terminalClass, inputTokens: call.tokens.input.value, outputTokens: call.tokens.output.value, receiptTokensMatch: true, suggestions: 3, answerHash, promptGone: true, usageDetailMatched: true, sameCallInBothWindows: true, occurredAt: call.occurredAt });
  } else if (mode === "pick") {
    const [app] = certified(before);
    const source = before.connections.toolSources.find(s => s.enabled && s.detail?.health === "ready" && s.detail.operations.length);
    const toolkit = p => p.toolkits.toolkits.find(t => t.toolkitId === (app.toolkitId ?? "default") && t.lifecycleState === "active");
    requireState(toolkit(before) && app.attachmentId, "Missing access identity.");
    const unassigned = `[...document.querySelectorAll('.go-btn')].filter(n => n.innerText.includes('No harness has access'))`;
    const openPicker = async (phase, rows = unassigned) => {
      await b.send('Page.bringToFront');
      await see(`document.hasFocus() && document.visibilityState === 'visible' && ${rows}.length === 1`);
      requireState(await b.evaluate(`(() => {
        const row = ${rows}[0];
        row.scrollIntoView({block:'center',behavior:'instant'}); row.focus();
        if (row.disabled || !row.matches(':focus') || !document.hasFocus()) return false;
        const keys = window.m8Keys = [];
        for (const type of ['keydown','keyup']) row.addEventListener(type, event => {
          if (event.isTrusted && event.key === ' ' && event.code === 'Space' && event.target === document.activeElement && document.hasFocus()) keys.push(type);
        }, {capture:true, once:true});
        return true;
      })()`), 'Cannot focus connection.');
      for (const type of ['keyDown','keyUp']) await b.send('Input.dispatchKeyEvent', { type, key: ' ', code: 'Space', windowsVirtualKeyCode: 32 });
      requireState(await b.evaluate(`window.m8Keys?.join() === 'keydown,keyup'`), 'Missing trusted Space events.');
      await press('.panel button', 'Pick harnesses');
      record(`keyboard-${phase}`, { focused: true, trustedSpacePair: true });
    };
    await side("Connections");
    await openPicker('initial');
    const checked = value => `[...document.querySelectorAll('.access-pick li')].some(row => row.querySelector('label')?.innerText.trim() === ${JSON.stringify(app.displayName)} && row.querySelector('[role=checkbox]:not(:disabled)[aria-checked=${value}]'))`;
    await see(checked(false));
    await press(".sheet button", "Cancel");
    await see(`!document.querySelector('.access-pick')`);
    const unchanged = read => [read.paused, read.product.toolkits, read.toolScopes, read.approvalRules, read.product.agentAccess.agents.filter(a => a.attached).map(a => [a.agentId, a.attachmentId, a.generation, a.toolsAttached, a.toolkitId]),
      read.product.connections.toolSources.map(s => [s.authorityId, s.connectionId, s.generation, s.enabled, s.detail?.health, s.detail?.operations])];
    requireState(JSON.stringify(unchanged(await status())) === JSON.stringify(unchanged(prepared)), "Access changed on cancel.");
    record("picker-cancel", { unassigned: 1, unchanged: true });
    await side("Connections");
    await openPicker('after-cancel');
    const sheet = `document.querySelector('.sheet')?.getAttribute('aria-label') === ${JSON.stringify(`${source.label} · Harness access`)}`;
    await see(`${sheet} && ${checked(false)}`);
    requireState(await b.evaluate(`(() => {
      const save = document.querySelector('.sheet form button[type=submit]');
      if (save?.innerText.trim() !== 'Save') return false;
      window.m8Saved = false;
      save.addEventListener('click', event => {
        window.m8Saved = (${visiblePress})(event, save) &&
          save.innerText.trim() === 'Save' && ${sheet} && ${checked(true)} && document.querySelectorAll('.access-pick li').length === 1 &&
          document.querySelector('.access-pick .thing-meta')?.innerText === 'Read only' && document.querySelector('#cer-limit')?.innerText.trim() === 'Read only';
      }, { capture:true, once:true });
      return true;
    })()`), 'Cannot observe the permission draft.');
    console.log("In the visible M8 access picker, select the only harness and Read only. Leave individual tools unchanged. Press Save and wait on Give more access.");
    const review = `window.m8Saved === true && ${sheet} && document.querySelector('.sheet h3')?.innerText === 'Give more access' && document.querySelectorAll('.sheet .lines li').length === 1 &&
      document.querySelector('.sheet .lines li')?.innerText.trim() === ${JSON.stringify(`Read only: ${app.displayName} in ${source.label}.`)}`;
    await until('No read-only review.', () => b.evaluate(review), 360_000);
    requireState(JSON.stringify(unchanged(await status())) === JSON.stringify(unchanged(prepared)), 'Access changed before confirmation.');
    await observePress('Give access', 'Saving…', review, 'Review the displayed access. Press Give access once, then return to Connections.');
    record('picker-review', { readOnly: true, observedSave: true, exactReview: true, unchangedBeforeConfirmation: true, observedConfirmation: true, progress: true });
    await until("No saved permission change.", async () => {
      const { product: p, paused, toolScopes, approvalRules } = await status();
      const operations = source.detail.operations.filter(op => op.sourceMinimum !== "block");
      const current = toolkit(p);
      const prior = toolkit(before);
      const exact = r => r.selector.authorityId === source.authorityId && r.selector.connectionId === source.connectionId &&
        r.selector.resourceKind === "tool" && r.selector.operationKey?.kind === "exact" && operations.some(op => op.operationKey === r.selector.operationKey.value);
      const retained = t => [t.slug, t.label, t.capabilities, t.defaultAction, t.rules.filter(r => !exact(r))];
      return !paused && p.daemon.status === "healthy" && current?.generation === prior.generation + 1 &&
        JSON.stringify(retained(current)) === JSON.stringify(retained(prior)) && current.rules.filter(exact).length === operations.length &&
        JSON.stringify(p.toolkits.toolkits.filter(t => t.toolkitId !== current.toolkitId)) === JSON.stringify(before.toolkits.toolkits.filter(t => t.toolkitId !== prior.toolkitId)) &&
        JSON.stringify([toolScopes, approvalRules]) === JSON.stringify([prepared.toolScopes, prepared.approvalRules]) &&
        operations.every(op => toolkit(p).rules.some(r => r.selector.authorityId === source.authorityId && r.selector.connectionId === source.connectionId &&
          r.selector.resourceKind === "tool" && r.selector.operationKey?.kind === "exact" && r.selector.operationKey.value === op.operationKey && r.action === (op.sourceMinimum === "allow" ? "allow" : "block"))) &&
        p.agentAccess.agents.filter(a => a.attached).length === 1 && certified(p).some(a => a.agentId === app.agentId && a.toolsAttached && a.attachmentId === app.attachmentId && a.generation === app.generation && a.toolkitId === app.toolkitId) &&
        p.connections.toolSources.length === 1 && p.connections.toolSources.some(s => s.connectionId === source.connectionId && s.generation === source.generation && s.enabled && s.detail?.health === "ready" && JSON.stringify(s.detail.operations) === JSON.stringify(source.detail.operations)) &&
        await b.evaluate(`document.querySelectorAll('.rows.links .go-btn').length === 1 && ${unassigned}.length === 0`);
    }, 600_000);
    await openPicker('after-save', `document.querySelectorAll('.rows.links .go-btn')`);
    await see(`${checked(true)} && document.querySelector('.access-pick .thing-meta')?.innerText === 'Read only'`);
    await press(".sheet button", "Cancel");
    await see(`!document.querySelector('.access-pick')`);
    record("picker-saved", { sameAttachment: true, changed: true, hintCleared: true, checked: true, readOnly: true, scopesUnchanged: true });
  } else if (mode === "retry") {
    await press('[aria-labelledby="add-model"] button.tile', 'OpenAI');
    await press('.sheet [aria-labelledby="cer-way"] button', 'API key');
    const form = `document.querySelector('.sheet h3')?.innerText === 'Add OpenAI' && !!document.querySelector('.sheet #cer-key[type=password]:required') &&
      document.querySelector('.sheet [aria-labelledby="cer-way"] button[aria-pressed=true]')?.innerText === 'API key'`;
    const emptyKey = `${form} && !!document.querySelector('#cer-key:invalid') && !!document.querySelector('.sheet button[type=submit]:disabled')`;
    await see(emptyKey);
    await observePress('Connect', 'Connecting…', form, 'In the untouched OpenAI sheet, submit the authorized revoked disposable key once. Wait for the rejection step.');
    await see(`${emptyKey} && document.querySelector('.sheet').innerText.includes('OpenAI did not accept that key.') &&
      document.querySelector('.sheet button[type=submit]').innerText === 'Try again' && document.querySelector('.sheet').innerText.includes('Paste a new key')`);
    const clean = read => !read.paused && read.product.daemon.status === 'healthy' && read.product.enclavisAccount.state === 'signed_out' &&
      !read.product.connections.toolSources.length && !read.product.connections.harnessSignIns?.length && read.product.usage.status === 'empty' &&
      !read.product.agentAccess.agents.some(a => a.attached || a.generation || a.lastGeneration);
    const rejected = await status();
    requireState(clean(rejected) && !rejected.product.connections.models.length, 'Rejected provider left a connection or usage behind.');
    record('key-rejected', { observedPress: true, cleared: true, retryDisabled: true, added: 0 });
    await press('.sheet button', 'Paste a new key');
    await see(`document.activeElement?.id === 'cer-key' && ${emptyKey}`);
    await observePress('Try again', 'Connecting…', form, 'Submit the authorized working disposable key with Try again. Do not attach an app.');
    await see(`!document.querySelector('.sheet') && !document.querySelector('#add-model') && document.querySelector('.welcome-foot .main')?.innerText === 'Set up all' && !${prompt}`);
    const accepted = await status();
    const [model] = accepted.product.connections.models;
    requireState(clean(accepted) && accepted.product.connections.models.length === 1 && usable(model) && model.provider === 'OpenAI' && model.detail.credentialMethod === 'api_key', 'Retry did not connect the chosen provider.');
    record('key-retry', { observedPress: true, enabledProvider: true, readyForSetup: true, attached: 0 });
  } else if (mode === "plan") {
    const plan = `[...document.querySelectorAll('#setup-found + .tiles button')].find(n => n.querySelector('b')?.innerText === 'ChatGPT from Codex')`;
    await see(`${plan}?.getAttribute('aria-pressed') === 'true'`);
    await press('.welcome .tile', 'ChatGPT from Codex');
    await see(`${plan}?.getAttribute('aria-pressed') === 'false' && !!document.querySelector('#add-model')`);
    await primary('Browse all providers');
    await side('Home');
    await see(`${plan}?.getAttribute('aria-pressed') === 'false' && !!document.querySelector('#add-model')`);
    const after = (await status()).product;
    requireState(!after.connections.models.length && !certified(after).length, "Deselection changed setup.");
    record("unticked-plan", { kept: true, added: 0 });
  } else if (mode === "expired") {
    await see(`!!document.querySelector('.welcome .tile:disabled') && document.querySelector('.welcome').innerText.includes('Sign-in expired')`);
    await press(".welcome-foot button", "Skip for now");
    await side("Models");
    await see(`[...document.querySelectorAll('.rows.links.found li')].some(row => row.innerText.includes('expired') && !row.querySelector('button[aria-label^="Use "]') && row.querySelector('button[aria-label="Sign in directly with OpenAI"]'))`);
    await press('.rows.links.found button[aria-label="Sign in directly with OpenAI"]', "Sign in directly");
    await see(`!!document.querySelector('#cer-way')`);
    await press(".sheet button", "Cancel");
    requireState(!(await status()).product.connections.models.length, "Provider changed on cancel.");
    record("expired", { reuseOff: true, matchingSheet: true, unchanged: true });
  } else if (mode === "provider") {
    const [provider] = before.connections.models;
    await see(`!document.querySelector('#setup-found, #add-model') && !${prompt} && document.querySelector('.welcome-foot .main')?.innerText === 'Open Harnesses' &&
      document.querySelector('#set-up-said')?.innerText.includes('choose Install')`);
    record('model-only', { enabledProvider: true, installed: 0, installOffered: true, noPrompt: true });
    exposeApps(ctx, ['codex', 'opencode']);
    await press('.welcome-body button', 'Look again');
    await see(`!document.querySelector('#add-model') && document.querySelector('.welcome-foot .main')?.innerText === 'Set up all' && !${prompt}`);
    const rescan = (await status()).product;
    const [current] = rescan.connections.models;
    requireState(rescan.connections.models.length === 1 && usable(current) && current.connectionId === provider.connectionId && current.generation === provider.generation &&
      rescan.usage.status === 'empty' && !rescan.agentAccess.agents.some(a => a.attached || a.lastGeneration) &&
      ['codex', 'opencode'].every(id => rescan.agentAccess.agents.some(a => a.agentId === id && a.installed && a.certified && a.supported && !a.detecting)), 'Provider or apps changed unexpectedly.');
    record('model-rescan', { sameProvider: true, sameGeneration: true, sameDaemon: true, certified: 2, attached: 0 });
    await press('.welcome .tile', 'Codex');
    await see(`document.querySelector('.welcome-foot .main')?.innerText === 'Set up OpenCode'`);
    await press('.welcome .tile', 'OpenCode');
    await see(`!!document.querySelector('.welcome-foot .main[aria-disabled=true]') && document.querySelector('#set-up-said')?.innerText.includes('Select an item')`);
    requireState(!certified((await status()).product).length, "Selection attached an app.");
    record('provider-only', { allToOneToNone: true, attached: 0 });
    await press('.welcome .tile', 'Codex');
    await see(`document.querySelector('.welcome-foot .main')?.innerText === 'Set up Codex'`);
    console.log('Pause the isolated Connect externally, then wait for the paused step.');
    await until('No pause observed.', async () => (await status()).paused === true, 600_000);
    await see(`${home} && !${prompt} && !document.querySelector('.welcome') && !!document.querySelector('.side [aria-labelledby=side-pause][aria-checked=true]')`);
    record('paused', { pauseControlReachable: true, noPrompt: true });
    console.log('Resume the isolated Connect externally.');
    await until('No resume observed.', async () => !(await status()).paused, 600_000);
    await see(`document.querySelector('.welcome-foot .main')?.innerText === 'Set up Codex' && !${prompt}`);
    record('resumed', { selectedOnlyCodex: true });
  } else {
    await primary("Open Models");
    await see(`!!document.querySelector('.mdl-head .sw[aria-pressed=false]:not(:disabled)') && !${prompt}`);
    record("models", { disabled: true, reachedSwitch: true });
  }
}

async function run() {
  guard();
  process.umask(0o077);
  const { scratch, harnesses, freePort } = await import("./lib/scratch.mjs");
  const { openBrowser } = await import("./lib/browser.mjs");
  const discovery = await import("./journeys/discovery-live.mjs");
  const journey = mode === "discovery" ? discovery : undefined;
  const apps = harnesses();
  requireState(apps.opencode === `${live}/bin/opencode` && apps.codex === `${live}/bin/codex` && !apps.pi, "Use the pinned OpenCode and Codex pair only.");
  const build = JSON.parse(readFileSync(join(root, 'artifacts/runtime-build-identity.json')));
  requireState(build.schema === 'EnclavisBuildIdentityV1' && /^[a-f0-9]{40}$/.test(build.source_commit) && /^[a-f0-9]{64}$/.test(build.executable_digest), 'Missing build identity.');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', interrupt);
  const dir = mkdtempSync(join(live, "r-"));
  privateDir(dir);
  const work = join(dir, "m8");
  const records = [];
  const record = (step, result) => { records.push({ step, at: new Date().toISOString(), ...result }); console.log(`pass: ${step}`); };
  let ctx, passed = false;
  try {
    mkdirSync(work, { mode: 0o700 });
    ctx = await scratch(work, { delegate: false, onboarding: true });
    for (const path of [ctx.dir, ctx.home, ctx.data, ctx.work, ctx.bin, ctx.evidence, join(ctx.data, "runtime"), ctx.env.TMPDIR]) privateDir(path);
    requireState(ctx.env.HOME === join(work, "home") && ctx.data === join(work, "data") && ctx.env.ENCLAVIS_CONNECT_DATA_DIR === ctx.data &&
      ctx.env.ENCLAVIS_CONNECT_HEADLESS === "on" && !ctx.env.ENCLAVIS_CONNECT_SOCKET && !ctx.delegatedModels &&
      ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT !== ctx.env.ENCLAVIS_CONNECT_API_PORT &&
      ctx.env.ENCLAVIS_CONNECT_SIDECAR === join(ctx.data, "runtime/connectd") && digest(ctx.env.ENCLAVIS_CONNECT_SIDECAR) === daemonHash &&
      digest(join(ctx.data, "runtime/conductor-runtime.cjs")) === runtimeHash && digest(join(ctx.data, "runtime/conductor-runtime-manifest.json")) === manifestHash, "Scratch isolation failed.");
    const port = await freePort();
    requireState(![ctx.env.ENCLAVIS_CONNECT_API_PORT, ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT].includes(String(port)), 'Port collision.');
    const origin = `http://127.0.0.1:${port}`;
    const socket = join(ctx.data, 'connectd.sock');
    // Same canonical runtime binding as m6-live. The daemon verifies its own binary and embedded inventory.
    const launch = {
      browser_port: port, commit: build.source_commit, control_socket: socket,
      executable_digest: build.executable_digest, executable_sha256: daemonHash,
      public_entrypoints: [{ kind: 'http', value: origin }, { kind: 'product_control', value: socket }],
      repo_path: root, schema: 'EnclavisRuntimeLaunchConfigV1',
    };
    const binding = join(ctx.dir, 'binding.json');
    const launchHash = createHash('sha256').update(JSON.stringify(launch)).digest('hex');
    writeFileSync(binding, JSON.stringify({ ...launch, schema: 'EnclavisRuntimeBindingV1', launch_config_digest: launchHash }), { flag: 'wx' });
    ctx.env.ENCLAVIS_CONNECT_RUNTIME_BINDING = binding;
    const service = `m8.${randomUUID()}`;
    ctx.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE = service;
    ctx.env.CONNECT = join(ctx.bin, "enclavis-connect");
    ctx.guard = () => {
      for (const path of [live, dir, work, ctx.home, ctx.data, join(ctx.data, 'runtime'), ctx.bin, ctx.evidence, ctx.work, ctx.env.TMPDIR]) privateDir(path);
      requireState(!interrupted && ctx.env.ENCLAVIS_CONNECT_RUNTIME_BINDING === binding && ctx.env.HOME === ctx.home && ctx.env.ENCLAVIS_CONNECT_DATA_DIR === ctx.data && ctx.env.ENCLAVIS_CONNECT_HEADLESS === 'on' &&
        ctx.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE === service && !ctx.env.ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN && !ctx.env.ENCLAVIS_CONNECT_SOCKET &&
        ctx.env.CONNECT === join(ctx.bin, 'enclavis-connect') && ctx.env.ENCLAVIS_CONNECT_SIDECAR === join(ctx.data, 'runtime/connectd'), 'Scratch changed.');
    };
    const stoppedPids = [];
    const stop = ctx.stopConnect;
    ctx.stopConnect = async options => {
      const pid = ctx.daemonPid;
      requireState(options?.graceful === true && !options.crash && pid > 0, 'Expected graceful shutdown.');
      await stop(options);
      requireState(!lstatSync(socket, { throwIfNoEntry: false }), 'Scratch control socket remained.');
      stoppedPids.push(pid);
    };
    let identity;
    ctx.verifyStatus = read => {
      ctx.guard();
      const diagnostics = read.product.daemon.diagnostics;
      const actual = `${diagnostics.processId}:${diagnostics.startedAt}:${read.browser.origin}`;
      const runtime = read.runtimeIdentity;
      requireState(read.schema === "ControlStatusV1" && read.browser.origin === origin &&
        read.agent.modelOrigin === `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}` &&
        read.agent.transport === "loopback-grant" && read.browser.transport === "authenticated-same-origin" &&
        read.browser.origin !== read.agent.modelOrigin && read.database.owner === "connectd" &&
        realpathSync(diagnostics.database.path) === join(ctx.data, "connect.sqlite") && diagnostics.processId > 0 && diagnostics.processId === ctx.daemonPid &&
        ![read.product.agentAccess, read.product.connections, read.product.enclavisConnections, read.product.catalogue].some(part => part.degradation === "stale_projection") &&
        !existsSync(join(ctx.data, "runtime/control-api-endpoint.json")) &&
        runtime.status === 'verified' && runtime.identity.process_identity.value === String(ctx.daemonPid) && runtime.identity.repo_path === root &&
        runtime.identity.commit === launch.commit && runtime.identity.executable_digest === launch.executable_digest && runtime.identity.launch_config_digest === launchHash &&
        (!identity || actual === identity), "Wrong scratch daemon.");
      if (!identity) record("scratch-runtime", { version: diagnostics.version, startedAt: diagnostics.startedAt, pid: ctx.daemonPid, binding: runtime.status, commit: launch.commit, inventory: launch.executable_digest, launchHash, isolatedDatabase: true, matchedHarnessPort: true });
      identity = actual;
    };
    const state = {};
    record('executables', { node: digest(process.execPath), codex: digest(apps.codex), opencode: digest(apps.opencode) });
    if (journey || mode === 'provider') await discovery.beforeStart(ctx, state);
    ctx.guard();
    await ctx.start();
    if (journey) {
      for (const step of journey.steps) {
        if (step.setup) identity = undefined; // The discovery journey deliberately restarts Connect.
        const files = await step.run(ctx, state);
        record(step.user ?? step.setup, { evidence: [files].flat().filter(Boolean).map(file => ({ name: file.slice(ctx.evidence.length + 1), sha256: digest(file) })) });
      }
    } else await observe(ctx, openBrowser, discovery, record);
    requireState(ctx.chromePid > 0, 'Chrome identity missing.');
    record('browser', { matchedProcess: true, isolatedProfile: true });
    ctx.guard();
    await ctx.stopConnect({ graceful: true });
    const observed = records.filter(r => r.step === 'scratch-runtime').map(r => r.pid);
    requireState(stoppedPids.length === (journey ? 2 : 1) && JSON.stringify(observed) === JSON.stringify(stoppedPids), 'Unmatched daemon exit.');
    record('daemon-stop', { graceful: true, stoppedPids, noSocket: true, restarts: journey ? 1 : 0 });
    passed = true;
  } finally {
    let cleaned = false, stopped = false;
    try { await ctx?.stop(); } catch { passed = false; }
    try {
      requireState(ctx?.browserExit && !ctx.browserExit.remaining.length && ctx.browserExit.pid === ctx.chromePid, 'No verified browser shutdown.');
      record('browser-exit', { ...ctx.browserExit, sha256: digest(join(ctx.evidence, 'browser-exit.json')) });
    } catch { passed = false; }
    try { stopped = !ctx || await until("Process still running.", () => ctx.stopped, 5_000); } catch { passed = false; }
    if (journey && passed) {
      try { renameSync(ctx.evidence, join(dir, "evidence")); } catch { passed = false; }
    }
    try {
      rmSync(work, { recursive: true, force: true });
      cleaned = !existsSync(work);
    } catch { passed = false; }
    passed = passed && !interrupted && stopped && cleaned;
    writeFileSync(join(dir, "result.json"), JSON.stringify({ mode, daemonHash, runtimeHash, manifestHash, passed, stopped, cleaned, records }, null, 2), { flag: "wx" });
    console.log(`Evidence: ${dir}/result.json`);
    if (!passed) process.exitCode = 1;
  }
}
run().catch(() => { console.error("M8 run refused or incomplete. Check the slot, package receipt and last completed step."); process.exitCode = 1; });
