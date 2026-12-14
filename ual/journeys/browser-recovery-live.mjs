import { createHash } from "node:crypto";
import { chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, renameSync, writeFileSync } from "node:fs";
import { networkInterfaces, userInfo } from "node:os";
import { isAbsolute, join } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { openBrowser } from "../lib/browser.mjs";
import { fail, repo } from "../lib/scratch.mjs";

export const title = "Recover authenticated Browser setup and verify removal across restarts";
export const needs = [];

const chrome = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const status = "browser.status query '{}'";
const remove = "browser.remove commit '{}'";
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const extension = "mfnicocicmmlkpjnaffgihfjhdgjkdjg";
export const disposableHome = join("/Users", "m6ual");

// The normal UAL runner provisions scratch before beforeStart. Only m6-live may run this journey.
export const isolated = () => {
  if (process.env.UAL_M6 !== "parent-slot-released:disposable-offline-mac" || process.getuid?.() === 0 || process.geteuid?.() !== process.getuid?.() || userInfo().username !== "m6ual" || userInfo().homedir !== disposableHome || process.env.HOME !== disposableHome) fail("M6 requires a released slot on a disposable m6ual Mac.");
  if (process.platform !== "darwin" || process.arch !== "arm64" || Object.values(networkInterfaces()).flat().some(address => !address.internal)) fail("M6 requires an offline Apple silicon Mac.");
};

export const scratchLink = async ctx => {
  isolated();
  const status = await ctx.type(`exec "$CONNECT" control product.status query '{}'`, { timeoutMs: 15_000 });
  const link = await ctx.type('exec "$CONNECT" link', { timeoutMs: 15_000 });
  const origin = status.code === 0 && JSON.parse(status.out).browser.origin;
  if (origin !== ctx.origin) fail("The browser door changed.");
  if (link.code || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/.test(origin) || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/#ticket=[\w-]{43}$/.test(link.out.trim()) || new URL(link.out.trim()).origin !== origin) fail("Expected a one-use link from scratch Connect.");
  return link.out.trim();
};

export const waitFor = async (read, why, timeout = 20_000) => {
  for (const end = Date.now() + timeout; Date.now() < end;) {
    const result = await read();
    if (result) return result;
    await pause(250);
  }
  fail(why);
};

export const signedIn = async (browser, desktop = false) => {
  const text = await browser.see(/Skip for now|Harnesses/);
  if (text.includes("Skip for now")) await browser.click("Skip for now");
  await browser.see(desktop ? "Permissions" : "This tab can add and attach");
  if (!await browser.evaluate(`location.hash === '' && !!sessionStorage.getItem('enclavis-connect-surface')`)) fail("The one-use link was not consumed.");
};

export const prepare = async ctx => {
  isolated();
  if (ctx.dir !== process.env.UAL_M6_RUN || !/^\/Users\/m6ual\/m6-[\w-]{6}$/.test(ctx.dir) || realpathSync(ctx.dir) !== ctx.dir || (lstatSync(ctx.dir).mode & 0o077)) fail("Use m6-live and a fresh private run directory.");
  if (!existsSync(chrome) || (process.env.UAL_CHROME ?? chrome) !== chrome) fail("Use Google Chrome in /Applications, as Connect does.");
  const busy = await ctx.type("/usr/bin/pgrep -x 'Google Chrome|browse|opencode-browse|connectd|enclavis-connect-desktop|enclavis-connect' >/dev/null");
  if (busy.code !== 1) fail("Use an isolated Mac without another Chrome or Browse process.");
  if (ctx.env.ENCLAVIS_CONNECT_HEADLESS !== "on" || ctx.env.HOME !== ctx.home || ctx.env.ENCLAVIS_CONNECT_DATA_DIR !== ctx.data ||
      ctx.env.ENCLAVIS_CONNECT_SOCKET || ctx.home === userInfo().homedir || ctx.home !== join(ctx.dir, "home") || ctx.data !== join(ctx.dir, "data") ||
      [ctx.home, ctx.data].some(path => realpathSync(path) !== path) || existsSync(join(ctx.home, "Library")) || existsSync(join(ctx.data, "connect.sqlite"))) {
    fail("Use a fresh absolute scratch directory with its own HOME and data.");
  }
  if (ctx.env.ENCLAVIS_CONNECT_SCRATCH_KEYCHAIN || ctx.env.ENCLAVIS_CONNECT_KEYCHAIN_SERVICE) fail("Unexpected keychain configuration.");
  ctx.env.CONNECT = join(ctx.bin, "enclavis-connect");
  ctx.env.PATH = "/usr/bin:/bin";
  if (ctx.env.ENCLAVIS_CONNECT_SIDECAR !== join(ctx.data, "runtime/connectd") || digest(readFileSync(ctx.env.ENCLAVIS_CONNECT_SIDECAR)) !== process.env.UAL_M6_DAEMON_SHA256) fail("Wrong packaged Connect.");
};

export const beforeStart = async (ctx, state) => {
  await prepare(ctx);
  const local = process.env.UAL_BROWSE;
  if (!local || !isAbsolute(local) || !local.startsWith(`${disposableHome}/`) || realpathSync(local) !== local || !lstatSync(local).isFile()) fail("Set UAL_BROWSE to the local pinned darwin-arm64 Browse executable.");
  const pins = JSON.parse(readFileSync(join(repo, "sources/upstream-pins.json"), "utf8"));
  const pin = pins.sources.find(source => source.name === "OpenCode Browse").release_artifacts["darwin-arm64"];
  const bytes = readFileSync(local);
  // Connect reuses this file only on a pin match. Never ask an older package to fetch its own release.
  if (digest(bytes) !== pin.binary_sha256 || !readFileSync(ctx.env.ENCLAVIS_CONNECT_SIDECAR).includes(pin.binary_sha256)) {
    fail("The local Browse executable and packaged Connect must match the checkout's Browse pin.");
  }
  state.root = join(ctx.data, "browser");
  state.cleanup = join(ctx.data, "browser-cleanup.json");
  state.program = join(state.root, "browse");
  state.moved = join(ctx.dir, "browse-aside");
  state.restore = () => {
    if (existsSync(state.program) || realpathSync(state.moved) !== state.moved || !lstatSync(state.moved).isFile() || digest(readFileSync(state.moved)) !== state.sha) fail("Cannot restore the pinned scratch program.");
    renameSync(state.moved, state.program);
  };
  state.sha = pin.binary_sha256;
  state.profile = join(ctx.home, "Library/Application Support/Google/Chrome");
  state.registration = join(state.profile, `External Extensions/${extension}.json`);
  mkdirSync(state.root, { mode: 0o700 });
  state.preload = () => writeFileSync(state.program, bytes, { flag: "wx", mode: 0o700 });
  state.preload();
  ctx.onStop(async () => {
    if (state.removed) return;
    // An interrupt can land between the two steps that demonstrate recovery.
    if (existsSync(state.moved)) state.restore();
    if (!ctx.daemonPid) fail("No scratch Connect to verify Browser cleanup.");
    const cleanup = await ctx.type(`exec "$CONNECT" control ${remove}`, { timeoutMs: 45_000 });
    if (cleanup.code || JSON.parse(cleanup.out).state !== "not_set_up" || existsSync(state.root) || existsSync(state.cleanup)) fail("Scratch Browser cleanup did not finish.");
  });
};

const control = async (ctx, name, action) => {
  const result = await ctx.type(`exec "$CONNECT" control ${action}`, { timeoutMs: 30_000 });
  const row = result.code === 0 && JSON.parse(result.out);
  if (row.schema !== "BrowserSetupStatusV1") fail("Browser did not return setup status.");
  const { state, paired, setUp, problem } = row;
  return { out: result.out, path: ctx.save(`${name}-status.json`, JSON.stringify({ state, paired, setUp, reason: problem?.reason, source: !!row.connectionId, canRecheck: row.canRecheck === true, removing: row.removing === true })) };
};

const checkBrowser = async (ctx, state, phase, expected, reason) => {
  let result = await control(ctx, phase, status);
  let row = JSON.parse(result.out);
  // After a restart the first status read can start the relay.
  const deadline = Date.now() + 15_000;
  while (expected === "enable" && row.state === "setting_up" && Date.now() < deadline) {
    await pause(500);
    result = await control(ctx, phase, status);
    row = JSON.parse(result.out);
  }
  const installed = expected !== "not_set_up";
  if (row.state !== expected || row.setUp !== installed || row.paired !== false || !row.browsers.includes("Google Chrome") ||
      (row.canRecheck === true) !== (reason === "Browser is unavailable") ||
      row.problem?.reason !== reason || existsSync(state.registration) !== installed) fail(`Unexpected Browser setup at ${phase}.`, result.path);
  if (installed) {
    if (row.browser !== "Google Chrome" || !row.connectionId || (state.id && row.connectionId !== state.id)) fail("Browser lost or replaced its connection.", result.path);
    if (reason && (!row.problem.cause || !row.problem.fix)) fail("Browser did not explain how to recover.", result.path);
    state.id = row.connectionId;
  } else if (row.connectionId !== undefined) fail("Browser still has a connection.", result.path);
  return result.path;
};

const checkSource = async (ctx, state, phase, expected) => {
  const answer = await ctx.type(`exec "$CONNECT" control product.status query '{}'`, { timeoutMs: 15_000 });
  if (answer.code) fail("Could not read the scratch connection list.");
  const { connections } = JSON.parse(answer.out).product;
  const rows = connections.toolSources.filter(row => row.label === "Browser" || row.connectionId === state.id || row.detail?.source.includes(state.sha));
  const evidence = ctx.save(`${phase}-sources.json`, JSON.stringify(rows.map(({ enabled, generation, protocol, detail }) => ({ enabled, generation, protocol, lifecycle: detail?.lifecycleState, operations: detail?.operations?.map(({ operationKey, sourceMinimum }) => ({ operationKey, sourceMinimum })) })), null, 2));
  const unavailable = expected === "verification_required";
  if ((connections.status === "degraded") !== unavailable) fail("Connection health disagrees with the Browse check.", evidence);
  if (!expected) {
    if (rows.length) fail("Browser is still listed after removal.", evidence);
    return evidence;
  }
  const [row] = rows;
  const source = `stdio:${JSON.stringify({ command: state.program, args: ["mcp"], sha256: state.sha })}`;
  if (rows.length !== 1 || row.connectionId !== state.id || row.protocol !== "mcp" || !row.enabled || row.detail?.source !== source || !Number.isInteger(row.generation) ||
      row.detail.lifecycleState !== expected || (state.generation !== undefined && state.generation !== row.generation)) fail("Expected the same single pinned Browser source.", evidence);
  if (row.detail.lastCheckFailed !== (unavailable ? "no_answer" : undefined)) fail("Browser did not retain or clear the failed check.", evidence);
  state.generation = row.generation;
  const policy = new Map(row.detail.operations.map(op => [op.operationKey, op.sourceMinimum]));
  if (policy.get("snapshot") !== "allow" || ["navigate", "click", "fill"].some(key => policy.get(key) !== "require_approval")) fail("Browser lost its read and change permissions.", evidence);
  return evidence;
};

const recheck = async (ctx, state, expected) => {
  const input = JSON.stringify({ connectionId: state.id });
  const result = await ctx.type('exec "$CONNECT" control connections.recheck commit "$INPUT"', { timeoutMs: 30_000, env: { INPUT: input } });
  if (result.code) fail("Connection check did not answer.");
  const checked = JSON.parse(result.out);
  if (checked.schema !== "ConnectionRecheckV1" || checked.connectionId !== state.id || checked.outcome !== expected) fail(`Expected Browse to report ${expected}.`);
  return ctx.save(`${expected}-recheck.json`, JSON.stringify({ outcome: checked.outcome }));
};

// Use the public, read-only policy query on the actual addresses. This is evidence of
// revision invalidation only; a delivered tool call needs a separate attached harness.
const query = async (ctx, action, input) => {
  const result = await ctx.type('exec "$CONNECT" control "$ACTION" query "$INPUT"', { env: { ACTION: action, INPUT: JSON.stringify(input) }, timeoutMs: 15_000 });
  if (result.code) fail("Could not read the scratch catalogue.");
  return JSON.parse(result.out);
};
const catalogue = async (ctx, state, phase) => {
  const tools = [];
  let cursor, revision;
  do {
    const page = await query(ctx, "catalogue.search", { resourceKind: "tool", sourceLabel: "Browser", cursor });
    if (page.schema !== "SearchPageV1" || !["empty", "ready"].includes(page.status) || !Number.isSafeInteger(page.authorityRevision) ||
        (revision !== undefined && revision !== page.authorityRevision) || tools.length > 500) fail("Incomplete Browser catalogue.");
    revision = page.authorityRevision;
    for (const { address } of page.items) {
      if (address.authorityId !== "local" || address.connectionId !== state.id || address.connectionGeneration !== state.generation) fail("Unexpected Browser source.");
      tools.push(address);
    }
    cursor = page.nextCursor;
    if (cursor && !page.items.length || !cursor && tools.length !== page.total) fail("Incomplete Browser catalogue page.");
  } while (cursor);
  if (phase === "current") {
    state.addresses = ["click", "fill"].map(key => {
      const address = tools.find(item => item.operationKey === key);
      if (!address) fail("Missing Browser page action.");
      return { address, catalogueRevision: revision, agentId: "opencode" };
    });
  } else if (tools.length) fail("Browser is still in the catalogue.");
  const results = [];
  for (const input of state.addresses) {
    const answer = await query(ctx, "catalogue.explain_policy", input);
    const expected = phase === "current" ? "unattached_agent" : "stale_catalogue";
    if (answer.schema !== "PolicyExplanationV1" || answer.status !== "failed" || answer.reason !== expected ||
        answer.address.connectionId !== state.id || answer.address.operationKey !== input.address.operationKey) fail("Unexpected Browser revision response.");
    results.push({ operation: input.address.operationKey, revision: input.catalogueRevision, reason: answer.reason });
  }
  return ctx.save(`${phase}-catalogue.json`, JSON.stringify({ total: tools.length, results }));
};

// Attribute the result to the page's own request, even with maintenance and
// status polling running. Retain neither HTTP headers nor raw protocol logs.
const visibleCommit = async (ctx, browser, label, actionId, connectionId, afterRequest = async () => {}) => {
  const requests = new Set();
  let finished, accepted;
  browser.on("Network.requestWillBeSent", ({ requestId, request }) => {
    if (request.url !== `${ctx.origin}/v1/ui/action` || !request.postData) return;
    let body;
    try { body = JSON.parse(request.postData); } catch { return; }
    if (body?.actionId === actionId && body.operation === "commit" && body.input?.connectionId === connectionId) requests.add(requestId);
  });
  browser.on("Network.loadingFinished", ({ requestId }) => { if (requests.has(requestId)) finished = requestId; });
  browser.on("Network.responseReceived", ({ requestId, response }) => {
    if (requests.has(requestId) && response.status === 200 && response.url === `${ctx.origin}/v1/ui/action`) accepted = requestId;
  });
  await browser.send("Network.enable");
  try {
    await Promise.all([browser.click(label), waitFor(() => { ctx.guard(); return requests.size; }, "The page did not send the change.").then(afterRequest)]);
    await waitFor(() => { ctx.guard(); return finished; }, "The change did not finish.", 45_000);
    if (requests.size !== 1 || accepted !== finished) fail("Missing, refused or duplicate change from the page.");
    const response = await browser.send("Network.getResponseBody", { requestId: finished });
    return JSON.parse(response.base64Encoded ? Buffer.from(response.body, "base64").toString() : response.body);
  } finally { await browser.send("Network.disable"); }
};

export const steps = [
  {
    user: "Open Connections in a fresh scratch Chrome profile and choose Set up for Browser.",
    see: "One step left asks me to enable the extension. The local Browse tools are registered once, without pairing.",
    run: async (ctx, state) => {
      const before = await checkBrowser(ctx, state, "before", "not_set_up");
      // Keep the one-use link out of transcripts. UAL disables extensions in this Chrome.
      const link = await scratchLink(ctx);
      if (existsSync(state.profile)) fail("Expected an unused scratch Chrome directory.");
      const browser = state.browser = await openBrowser(ctx, { profile: state.profile, noLoginImport: true });
      await browser.go(link);
      await signedIn(browser);
      await browser.click("Connections");
      await browser.see(/Google Chrome\s+Not set up/);
      const first = await browser.shot("before-setup");
      if (digest(readFileSync(state.program)) !== state.sha) fail("The scratch Browse program changed before setup.", first);
      await browser.click("Set up");
      await browser.see("Quit Google Chrome and open it again. Then choose Enable extension.");
      await browser.see("One step left");
      const waiting = await browser.shot("enable-extension");
      await browser.go("about:blank"); // End the page's status polling before interrupting Browse.
      return [before, first, waiting, await checkBrowser(ctx, state, "waiting", "enable"), await checkSource(ctx, state, "waiting", "connected")];
    },
  },
  {
    user: "Move the scratch Browse program aside, check the connection and restart Connect while the program is missing.",
    see: "Connect reports the changed program, then a failed check. Browser stays unavailable across restart with its original connection.",
    run: async (ctx, state) => {
      const moved = state.moved;
      if (existsSync(moved)) fail("Expected an unused location for the scratch program.");
      renameSync(state.program, moved);
      try {
        const missing = await checkBrowser(ctx, state, "missing", "unavailable", "The browser program changed");
        const failed = await recheck(ctx, state, "no_answer");
        const unavailable = await checkBrowser(ctx, state, "failed", "unavailable", "Browser is unavailable");
        await ctx.stopConnect();
        isolated();
        await ctx.start();
        const restarted = await checkBrowser(ctx, state, "restarted", "unavailable", "Browser is unavailable");
        await state.browser.go(await scratchLink(ctx));
        await signedIn(state.browser);
        await state.browser.click("Connections");
        await state.browser.see("Check connection");
        return [missing, failed, unavailable, restarted, await state.browser.shot("recheck-browser"), await checkSource(ctx, state, "restarted", "verification_required")];
      } catch (error) {
        state.restore();
        throw error;
      }
    },
  },
  {
    user: "Put the same Browse program back and check the connection again.",
    see: "Browse answers again. The original connection resumes at Enable extension with no duplicate or false pairing.",
    run: async (ctx, state) => {
      const { browser } = state;
      state.restore();
      const answer = await visibleCommit(ctx, browser, "Check connection", "connections.recheck", state.id);
      if (answer.schema !== "ConnectionRecheckV1" || answer.connectionId !== state.id || answer.outcome !== "answered") fail("The visible check did not recover Browser.");
      await state.browser.see("One step left");
      const recovered = await checkBrowser(ctx, state, "recovered", "enable");
      const shot = await state.browser.shot("restored-browser");
      return [recovered, ctx.save("ui-recheck.json", JSON.stringify({ requests: 1, outcome: answer.outcome })), await checkSource(ctx, state, "recovered", "connected"), await catalogue(ctx, state, "current"), shot];
    },
  },
  {
    user: "Remove with Browse missing, restart and restore the program.",
    see: "Removal stays incomplete. Polling after restart never pairs again or restores the source.",
    run: async (ctx, state) => {
      const moved = state.moved;
      if (existsSync(moved)) fail("Unexpected file in scratch.");
      await state.browser.click("Manage Browser");
      await state.browser.click("Remove");
      await state.browser.see("Harnesses stop using Browser.");
      renameSync(state.program, moved);
      const paths = [];
      try {
        const first = await visibleCommit(ctx, state.browser, "Remove Browser", "browser.remove", state.id);
        if (first.schema !== "BrowserSetupStatusV1" || !first.removing || !first.setUp || first.connectionId !== undefined || first.problem?.reason !== "Browser removal did not finish") fail("The first removal did not preserve retry state.");
        await state.browser.see("Browser removal did not finish");
        paths.push(ctx.save("ui-remove.json", JSON.stringify({ matchedSource: true, requests: 1, removing: first.removing, reason: first.problem.reason })));
        await state.browser.go("about:blank");
        for (const name of ["incomplete", "after-restart"]) {
          if (name === "after-restart") { await ctx.stopConnect(); isolated(); await ctx.start(); }
          const result = await control(ctx, name, status);
          const row = JSON.parse(result.out);
          if (!row.setUp || !row.removing || row.state !== "unavailable" || row.connectionId || row.problem?.reason !== "Browser removal did not finish" || !existsSync(state.registration)) fail("Lost Browser retry state.", result.path);
          paths.push(result.path, await checkSource(ctx, state, name));
          if (name === "incomplete") paths.push(await catalogue(ctx, state, "disconnected"));
        }
      } finally { state.restore(); }
      await state.browser.go(await scratchLink(ctx));
      await signedIn(state.browser);
      await state.browser.click("Connections");
      await state.browser.see("Browser removal did not finish");
      paths.push(await state.browser.shot("removal-retry"));
      return paths;
    },
  },
  {
    user: "Retry removal while a private Browser subfolder cannot be emptied. Restart before the final retry.",
    see: "A partial filesystem cleanup stays removable without a program, connection or registration.",
    run: async (ctx, state) => {
      const locked = join(state.root, "cleanup-check");
      if (realpathSync(state.root) !== state.root || existsSync(state.cleanup) || digest(readFileSync(state.program)) !== state.sha) fail("Unexpected cleanup location or program.");
      mkdirSync(locked, { mode: 0o700 });
      writeFileSync(join(locked, "scratch"), "M6", { flag: "wx" });
      const partial = () => {
        ctx.guard();
        const marker = lstatSync(state.cleanup);
        if (!marker.isFile() || marker.uid !== process.getuid() || (marker.mode & 0o077) || realpathSync(locked) !== locked ||
            readFileSync(join(locked, "scratch"), "utf8") !== "M6" || existsSync(state.registration) || existsSync(join(state.root, "setup.json"))) fail("Unexpected partial deletion.");
        const bytes = readFileSync(state.cleanup);
        const record = JSON.parse(bytes);
        if (record.removing !== true || record.owner?.id !== state.id || record.owner?.generation !== state.generation) fail("Wrong removal marker.");
        return !existsSync(state.program) && digest(bytes);
      };
      await state.browser.go("about:blank");
      chmodSync(locked, 0o500);
      try {
        const attempt = await control(ctx, "partial-cleanup", `browser.remove commit '{"connectionId":null}'`);
        const row = JSON.parse(attempt.out);
        if (!row.removing || !row.setUp || row.connectionId || row.problem?.reason !== "Browser removal did not finish") fail("Partial deletion lost ownership.");
        // Recursive removal can reject before sibling unlinks finish.
        const marker = await waitFor(partial, "The program was not removed before restart.", 3000);
        await ctx.stopConnect();
        await ctx.start();
        const restarted = await control(ctx, "partial-restart", status);
        const pending = JSON.parse(restarted.out);
        if (!pending.removing || !pending.setUp || pending.connectionId || pending.paired || pending.problem?.reason !== row.problem.reason ||
            partial() !== marker) fail("Restart lost the last removal step.");
        await state.browser.go(await scratchLink(ctx));
        await signedIn(state.browser);
        await state.browser.click("Connections");
        await state.browser.see("Browser removal did not finish");
        return [attempt.path, restarted.path, await checkSource(ctx, state, "partial-restart"), ctx.save("partial-files.json", JSON.stringify({ markerSha256: marker, unchangedAcrossRestart: true, lockedFileRetained: true, programRemoved: true, registrationRemoved: true }))];
      } finally {
        if (existsSync(locked) && realpathSync(locked) === locked) chmodSync(locked, 0o700);
      }
    },
  },
  {
    user: "Choose Manage Browser, retry Remove and poll while it runs.",
    see: "Browser returns to Not set up. Its connection, extension request and scratch Browse folder are gone.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.click("Manage Browser");
      let poll;
      const retry = await visibleCommit(ctx, browser, "Remove", "browser.remove", null, async () => { poll = await control(ctx, "concurrent-status", status); });
      if (retry.schema !== "BrowserSetupStatusV1" || retry.setUp !== false || retry.state !== "not_set_up") fail("Browser did not confirm cleanup.");
      await browser.see(/Google Chrome\s+Not set up/);
      const shot = await browser.shot("removed");
      await browser.go("about:blank");
      const removed = await control(ctx, "remove", status);
      const concurrent = JSON.parse(poll.out);
      if (concurrent.connectionId || concurrent.paired || !(concurrent.state === "not_set_up" && !concurrent.setUp || concurrent.state === "unavailable" && concurrent.problem?.reason === "Browser removal did not finish")) fail("Polling revived a removed source.", poll.path);
      if (JSON.parse(removed.out).state !== "not_set_up" || existsSync(state.root) || existsSync(state.cleanup)) fail("Browser removal did not finish.", removed.path);
      await ctx.stopConnect(); isolated(); await ctx.start();
      const paths = [shot, removed.path, poll.path, ctx.save("ui-retry.json", JSON.stringify({ cleanupOnly: true, requests: 1, state: retry.state })), await checkBrowser(ctx, state, "removed", "not_set_up"), await checkSource(ctx, state, "removed")];
      if (existsSync(state.root) || existsSync(state.cleanup)) fail("Browser setup returned after removal.");
      state.removed = true;
      return paths;
    },
  },
];

// This route needs the genuine extension delivered offline into a new profile.
// Observe Chrome's target events, never press a button on the extension or save its URL.
export const refusal = {
  user: "Refuse Browse pairing once and leave Connect running through a restart.",
  see: "The refusal survives polling, 30 seconds and restart without another pairing link.",
  run: async (ctx, state) => {
    if (!ctx.observeBrowse || !process.stdin.isTTY || process.env.UAL_M6_EXTENSION !== "offline-disposable-browse-only") fail("Refusal requires the isolated extension route.");
    const browser = await openBrowser(ctx, { profile: state.profile, noLoginImport: true, observeBrowse: true });
    const welcome = `chrome-extension://${extension}/welcome.html#code=`;
    const links = new Set();
    let invalid = false, port, extensionSeen = false;
    const observe = ({ targetInfo: { url, targetId, type } }) => {
      if (url.startsWith(`chrome-extension://${extension}/`) && ["background_page", "service_worker"].includes(type)) extensionSeen = true;
      if (!url.startsWith(welcome)) return;
      const parsed = /^([A-Z0-9]{8})(?:&port=([1-9]\d{0,4}))?$/.exec(url.slice(welcome.length));
      if (!parsed || Number(parsed[2]) > 65535) { invalid = true; return; }
      port = Number(parsed[2] ?? 19988);
      links.add(`${targetId}:${digest(url)}`);
    };
    for (const event of ["Target.targetCreated", "Target.targetInfoChanged"]) browser.root.on(event, observe);
    ctx.guard();
    await browser.root.send("Target.setDiscoverTargets", { discover: true });
    console.log("Waiting for the genuine offline Browse extension in this new Chrome profile. Leave the blank tab open.");
    await waitFor(() => { ctx.guard(); return extensionSeen; }, "No Browse background target in the disposable Chrome profile.", 120_000);
    await browser.go(await scratchLink(ctx));
    await signedIn(browser);
    await browser.click("Connections");
    await browser.see(/Google Chrome\s+Not set up/);
    if (links.size || invalid || digest(readFileSync(state.program)) !== state.sha) fail("Unexpected initial extension state.");
    await browser.click("Set up");
    await waitFor(() => { ctx.guard(); return links.size || invalid; }, "No real Browse pairing link.", 90_000);
    if (invalid || links.size !== 1) fail("Invalid pairing link.");
    const probe = await ctx.type('exec "$BROWSE" status --json', { env: { BROWSE: state.program, OPENCODE_BROWSER_HOME: join(state.root, "home"), OPENCODE_BROWSER_AUTO_UPDATE: "off" }, timeoutMs: 12_000 });
    const relay = !probe.code && JSON.parse(probe.out).relay;
    if (!relay?.running || relay.endpoint !== `http://127.0.0.1:${port}`) fail("Pairing link does not match the real loopback relay.");
    console.log("Refuse pairing in the scratch Browse extension now. Do not accept it.");
    await browser.see("This setup no longer has permission to pair", { timeoutMs: 120_000 });
    const paths = [], samples = [];
    const stopped = async phase => {
      const result = await control(ctx, phase, status);
      const row = JSON.parse(result.out);
      const pair = await ctx.type('exec /usr/bin/pgrep -f "^$BROWSE pair( |$)"', { env: { BROWSE: state.program }, timeoutMs: 3000 });
      if (pair.code !== 1 || invalid || links.size !== 1 || !row.setUp || !row.connectionId || (state.id && row.connectionId !== state.id) || row.paired || row.state !== "unavailable" || row.problem?.cause !== "This setup no longer has permission to pair") fail("Browser renewed a refused setup.");
      state.id = row.connectionId;
      samples.push({ phase, at: Date.now(), links: links.size, pairingChild: false });
      paths.push(result.path);
    };
    await stopped("refused");
    while (Date.now() - samples[0].at < 30_000) { ctx.guard(); await pause(500); }
    await stopped("refused-30s");
    await browser.go("about:blank");
    await ctx.stopConnect();
    await ctx.start();
    await stopped("refused-restart");
    await browser.go(await scratchLink(ctx));
    await signedIn(browser);
    await browser.click("Connections");
    await browser.see("This setup no longer has permission to pair");
    await stopped("refused-reopened");
    const removed = await control(ctx, "refused-remove", remove);
    if (JSON.parse(removed.out).state !== "not_set_up" || existsSync(state.root) || existsSync(state.cleanup) || invalid || links.size !== 1) fail("Refused setup was not removed.");
    paths.push(await checkSource(ctx, state, "refused-removed"));
    state.removed = true;
    return [...paths, removed.path, ctx.save("refusal.json", JSON.stringify({ extensionSeen, port, samples }))];
  },
};
