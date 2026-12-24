// A model delegation the owner gives with `enclavis-connect delegate`: on a headless Connect with
// --confirm, and where the Connect window is open, with one Approve there. The credential goes only
// into the file the command names; it is never printed and never saved as evidence.
//
// The scratch Connect stays headless, so it never reaches a keychain. Its window is a stand in that
// passes Connect's peer check (ENCLAVIS_CONNECT_WINDOW_PATH); the journey then holds the window seat
// on the socket and answers asks with the seat's key, as the Connect window does.
import { lstatSync, readFileSync, readdirSync, symlinkSync, writeFileSync, chmodSync, existsSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";
import { asWindow, programAskShown, takeSeat } from "../lib/window-seat.mjs";

export const title = "Delegate this Connect's models with one command and the window's Approve";
export const needs = [];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secrets = [];
const hide = (text) => secrets.reduce((shown, [secret, name]) => shown.split(secret).join(name), String(text));
const CREDENTIAL = /^ecd_[A-Za-z0-9_-]{43}\n$/;
const ask = { messages: [{ role: "user", content: "Reply with the single word ok" }] };

/** One typed line, kept with every credential hidden. It fails when the exit is not the one wanted. */
const typed = async (ctx, name, line, code = 0) => {
  const result = await ctx.type(line);
  const path = ctx.save(`${name}.txt`, hide(`$ ${line}\nexit ${result.code}\n--- stdout\n${result.out}\n--- stderr\n${result.err}`));
  if (result.code !== code) fail(`"${line}" ended with exit ${result.code}, not ${code}.`, path);
  if (/ecd_[A-Za-z0-9_-]{20}/.test(result.out + result.err)) fail(`"${line}" printed a credential.`, path);
  return { ...result, path };
};

/** The credential file: mode 0600, owned here, one credential. The credential joins the hidden ones. */
const credentialIn = (ctx, name, file) => {
  const found = lstatSync(file);
  const text = readFileSync(file, "utf8");
  const ok = found.isFile() && (found.mode & 0o777) === 0o600 && found.uid === process.getuid() && CREDENTIAL.test(text);
  if (CREDENTIAL.test(text)) secrets.push([text.trim(), `[delegation ${name}]`]);
  const path = ctx.save(`${name}-file.txt`, `file ${file}\nplain file: ${found.isFile()}\nmode ${(found.mode & 0o777).toString(8)}\nowner is this user: ${found.uid === process.getuid()}\nholds one delegation credential: ${CREDENTIAL.test(text)}\n`);
  if (!ok) fail(`The credential file for ${name} is not a 0600 file holding one credential.`, path);
  return { token: text.trim(), path };
};

/** One HTTP call to the harness port, kept with every credential hidden. */
const call = async (ctx, name, url, { token, body } = {}) => {
  const answer = await fetch(url, { method: body ? "POST" : "GET", headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(body ? { "content-type": "application/json" } : {}) }, ...(body ? { body: JSON.stringify(body) } : {}) });
  const text = await answer.text();
  return { status: answer.status, text, path: ctx.save(`${name}.txt`, hide(`${body ? "POST" : "GET"} ${url}\nauthorization: ${token ? `Bearer ${token}` : "none"}\n${body ? `${JSON.stringify(body)}\n` : ""}--- answered ${answer.status}\n${text}`)) };
};
const expect = (result, status, what) => { if (result.status !== status) fail(`${what} answered ${result.status}, not ${status}.`, result.path); return result.path; };
const modelCall = (ctx, state, name, token, model = state.model) => call(ctx, name, `${state.door}/v1/chat/completions`, { token, body: { model, ...ask } });

const delegations = async (ctx, name) => {
  const listed = await typed(ctx, name, "enclavis-connect delegate list --json");
  return { labels: JSON.parse(listed.out).map((item) => item.label), path: listed.path };
};

export const steps = [
  {
    setup: "Connect has a stand in model and the Team notes tool service.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.door = `http://127.0.0.1:${ctx.env.ENCLAVIS_CONNECT_HARNESS_PORT}`;
      return connectModelAndNotes(ctx, state.fixtures);
    },
  },
  {
    user: "On a headless Connect: runs enclavis-connect delegate \"Headless box\" --to-file headless.key --confirm, then a program asks the model with that file.",
    see: "The command says where it saved the delegation and prints no credential. The file is 0600 with one credential, and the model answers ok.",
    run: async (ctx, state) => {
      const file = join(ctx.work, "headless.key");
      const made = await typed(ctx, "headless-delegate", `enclavis-connect delegate "Headless box" --to-file ${file} --confirm`);
      if (!made.out.includes(`Saved the delegation "Headless box" to ${file}`)) fail("The command did not say where it saved the delegation.", made.path);
      const kept = credentialIn(ctx, "headless", file);
      state.headless = kept.token;
      const models = await call(ctx, "headless-models", `${state.door}/v1/models`, { token: kept.token });
      expect(models, 200, "The model list with the headless delegation");
      state.model = JSON.parse(models.text).data?.[0]?.id;
      if (!state.model) fail("The model list is empty.", models.path);
      const answer = await modelCall(ctx, state, "headless-model-call", kept.token);
      expect(answer, 200, "The model call with the headless delegation");
      if (JSON.parse(answer.text).choices?.[0]?.message?.content !== "ok") fail("The model did not answer ok.", answer.path);
      return [made.path, kept.path, models.path, answer.path];
    },
  },
  {
    user: "Tries a file others can read, a symbolic link, and no --confirm with no Connect window.",
    see: "Each is refused with its reason and exit 1. The files stay as they were, no new file shows, and no delegation is made.",
    run: async (ctx) => {
      const open = join(ctx.work, "open.key"); writeFileSync(open, "keep me\n"); chmodSync(open, 0o644);
      const link = join(ctx.work, "link.key"); symlinkSync(join(ctx.work, "elsewhere.key"), link);
      const none = join(ctx.work, "no-confirm.key");
      const paths = [
        (await typed(ctx, "refused-open-file", `enclavis-connect delegate "Open file" --to-file ${open} --confirm`, 1)),
        (await typed(ctx, "refused-symlink", `enclavis-connect delegate "Link" --to-file ${link} --confirm`, 1)),
        (await typed(ctx, "refused-no-confirm", `enclavis-connect delegate "No confirm" --to-file ${none}`, 1)),
      ];
      const wanted = ["not yours alone (mode 0600)", "is a symbolic link", "run it again with --confirm"];
      paths.forEach((result, index) => { if (!result.err.includes(wanted[index])) fail(`The refusal did not say: ${wanted[index]}`, result.path); });
      const files = ctx.save("refused-files.txt", `open.key: ${readFileSync(open, "utf8").trim()} mode ${(lstatSync(open).mode & 0o777).toString(8)}\nelsewhere.key exists: ${existsSync(join(ctx.work, "elsewhere.key"))}\nno-confirm.key exists: ${existsSync(none)}\n`);
      if (readFileSync(open, "utf8") !== "keep me\n" || existsSync(join(ctx.work, "elsewhere.key")) || existsSync(none)) fail("A refused delegation wrote a file.", files);
      const listed = await delegations(ctx, "list-after-refusals");
      if (listed.labels.join("|") !== "Headless box") fail("A refused delegation was made.", listed.path);
      return [...paths.map((result) => result.path), files, listed.path];
    },
  },
  {
    user: "On the headless Connect: tries delegate \"Always on\" --no-end --hours 2, then --no-end while Permissions cap token lifetimes at two hours, then lifts the cap and runs delegate \"Always on\" --to-file always.key --no-end --confirm. A program asks the model with that file.",
    see: "--no-end with --hours shows the usage and exits 2. Under the cap Connect refuses it and exits 1, with no file. With no cap the command says the delegation lasts until you revoke it, the file is 0600 with one credential, the list shows no end, and the model answers ok.",
    run: async (ctx, state) => {
      const file = join(ctx.work, "always.key");
      const both = await typed(ctx, "no-end-with-hours", `enclavis-connect delegate "Always on" --to-file ${file} --no-end --hours 2 --confirm`, 2);
      if (!both.err.includes("[--hours <n> | --no-end]")) fail("--no-end with --hours did not show the usage.", both.path);
      const capped = await ctx.check("cap-two-hours", `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key: "token_lifetime", value: 2 * 3_600_000 })}' --confirm`, []);
      const refused = await typed(ctx, "no-end-under-cap", `enclavis-connect delegate "Always on" --to-file ${file} --no-end --confirm`, 1);
      if (!refused.err.includes("Permissions cap how long tokens last. Pick a lifetime.") || existsSync(file)) fail("Connect did not refuse a delegation with no end under the cap.", refused.path);
      const lifted = await ctx.check("cap-lifted", `enclavis-connect control trust.change commit '${JSON.stringify({ scope: "home", key: "token_lifetime", value: null })}' --confirm`, []);
      const made = await typed(ctx, "no-end-delegate", `enclavis-connect delegate "Always on" --to-file ${file} --no-end --confirm`);
      if (!made.out.includes(`Saved the delegation "Always on" to ${file}. It may use any model on this Connect, and nothing else, until you revoke it.`)) fail("The command did not say the delegation lasts until you revoke it.", made.path);
      const kept = credentialIn(ctx, "always", file);
      state.always = kept.token;
      const json = await typed(ctx, "no-end-list-json", "enclavis-connect delegate list --json");
      if (JSON.parse(json.out).find((item) => item.label === "Always on")?.expiresAt !== null) fail("The list does not show Always on with no end.", json.path);
      const answer = await modelCall(ctx, state, "no-end-model-call", kept.token);
      expect(answer, 200, "The model call with the Always on delegation");
      if (JSON.parse(answer.text).choices?.[0]?.message?.content !== "ok") fail("The model did not answer ok.", answer.path);
      const listed = await typed(ctx, "no-end-list", "enclavis-connect delegate list");
      if (!listed.out.includes("Always on: any model, until you revoke it, 1 call")) fail("The list does not say Always on lasts until you revoke it.", listed.path);
      return [both.path, capped.path, refused.path, lifted.path, made.path, kept.path, json.path, answer.path, listed.path];
    },
  },
  {
    user: "Opens the Connect window: Connect restarts with its window beside it, and the window takes its seat.",
    see: "Before, Connect refuses the seat to a program that is not its window. After, the window gets the seat, and a second seat is refused.",
    run: async (ctx, state) => {
      const before = await takeSeat(ctx);
      const refused = ctx.save("seat-before-window.txt", `seat asked with no Connect window: ${before.status}\n${before.text ?? ""}`);
      if (before.status !== 403) fail("Connect gave the window seat with no window.", refused);
      const standIn = join(ctx.dir, "window-stand-in");
      writeFileSync(standIn, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
      ctx.env.ENCLAVIS_CONNECT_WINDOW_PATH = standIn;
      await ctx.stopConnect(); await ctx.start();
      state.seat = await takeSeat(ctx);
      ctx.onStop(() => state.seat.release?.());
      const second = await takeSeat(ctx);
      const held = ctx.save("seat-with-window.txt", `seat asked by the window: ${state.seat.status}, key given: ${typeof state.seat.key === "string" && state.seat.key.length > 20}\nsecond seat: ${second.status}\n${second.text ?? ""}`);
      if (state.seat.status !== 200 || typeof state.seat.key !== "string" || second.status !== 409) fail("The window did not hold the seat alone.", held);
      return [refused, held];
    },
  },
  {
    user: "Runs enclavis-connect delegate \"Laptop\" --models <the model> --to-file laptop.key, with no --confirm, and presses Approve in the window.",
    see: "The window shows Connect's words: Let “Laptop” use only the model for 1 hour. After Approve the command saves the file, 0600 with one credential. The model answers ok, another model is refused, the list shows Laptop, and Activity keeps who asked and who approved.",
    run: async (ctx, state) => {
      const file = join(ctx.work, "laptop.key");
      const running = typed(ctx, "laptop-delegate", `enclavis-connect delegate "Laptop" --models ${state.model} --to-file ${file}`);
      const shown = await programAskShown(ctx, state, "laptop");
      const words = `Let “Laptop” use only ${state.model} of your models for 1 hour`;
      if (shown.ask.lines?.[0] !== words) fail(`The window did not show: ${words}`, shown.path);
      if (existsSync(file)) fail("The file was written before Approve.", shown.path);
      const approved = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "approve", askId: shown.ask.askId });
      const approval = ctx.save("laptop-approve.txt", `approve answered ${approved.status}\n${approved.text}`);
      if (approved.status !== 200) fail("The window's Approve was refused.", approval);
      const made = await running;
      if (!made.out.includes(`Saved the delegation "Laptop" to ${file}. It may use ${state.model} on this Connect`)) fail("The command did not say what it saved.", made.path);
      const kept = credentialIn(ctx, "laptop", file);
      state.laptop = kept.token;
      const answer = await modelCall(ctx, state, "laptop-model-call", kept.token);
      expect(answer, 200, "The model call with the Laptop delegation");
      const other = expect(await modelCall(ctx, state, "laptop-other-model", kept.token, "not-the-delegated-model"), 403, "Another model with the Laptop delegation");
      const listed = await typed(ctx, "list-after-approve", "enclavis-connect delegate list");
      if (!listed.out.includes(`Laptop: ${state.model}, ends`) || !listed.out.includes("Headless box: any model, ends")) fail("The list does not show both delegations.", listed.path);
      const activity = await ctx.check("activity-row", `sqlite3 "${join(ctx.data, "connect.sqlite")}" "SELECT scope, key, value_json, note FROM trust_changes WHERE key = 'browser_change' ORDER BY rowid DESC LIMIT 1"`, ["program|browser_change|\"Delegate your models\"|", `${words}. Asked by a program on this Mac, approved by you in the app`]);
      return [shown.path, approval, made.path, kept.path, answer.path, other, listed.path, activity.path];
    },
  },
  {
    user: "Opens the Models page in the Connect window, in light and dark.",
    see: "A Delegations shelf lists Headless box, Always on and Laptop with their models, when they end (Always on: until you revoke it) and their calls, each with a Revoke button of one width. No credential and no id shows.",
    run: async (ctx, state) => {
      await openWindow(ctx, state);
      await state.browser.click("Models");
      const text = await state.browser.see(/Delegations[\s\S]*Laptop/i, { name: "no-delegations-shelf" });
      for (const want of ["Headless box", "Any model", `${state.model}, ends in`, "Any model, until you revoke it", /\d+ calls?, last /]) if (!(want instanceof RegExp ? want.test(text) : text.includes(want))) fail(`The Models page did not show: ${want}`, await state.browser.shot("delegations-missing"), ctx.save("models-page.txt", text));
      const page = ctx.save("models-page.txt", hide(text));
      if (/ecd_|dlg_|tok_/.test(text)) fail("The Models page shows a credential or an id.", page);
      const widths = await state.browser.evaluate(`JSON.stringify([...document.querySelectorAll('section[aria-label="Delegations"] .row-end button')].map((node) => Math.round(node.getBoundingClientRect().width)))`);
      const measured = ctx.save("revoke-widths.txt", `Revoke button widths: ${widths}\n`);
      if (JSON.parse(widths).length !== 3 || new Set(JSON.parse(widths)).size !== 1) fail("The Revoke buttons are not one width.", measured);
      await state.browser.evaluate(`document.querySelector('section[aria-label="Delegations"]').scrollIntoView({ block: "center" }); document.documentElement.dataset.theme = "light"`);
      await pause(400);
      const light = await state.browser.shot("delegations-light");
      await state.browser.evaluate(`document.documentElement.dataset.theme = "dark"`);
      await pause(400);
      const dark = await state.browser.shot("delegations-dark");
      return [page, measured, light, dark];
    },
  },
  {
    user: "Runs enclavis-connect delegate revoke \"Headless box\" and delegate revoke \"Always on\", then presses Revoke on Laptop in the window and confirms.",
    see: "Each credential answered 200 before and answers 401 after. A revoke of a label nobody has ends with exit 1. The shelf goes away when both are gone.",
    run: async (ctx, state) => {
      const before = expect(await modelCall(ctx, state, "headless-before-revoke", state.headless), 200, "The headless delegation before its revoke");
      const revoked = await typed(ctx, "cli-revoke", "enclavis-connect delegate revoke \"Headless box\"");
      if (!revoked.out.includes("Revoked \"Headless box\"")) fail("The revoke did not say so.", revoked.path);
      const after = expect(await modelCall(ctx, state, "headless-after-revoke", state.headless), 401, "The headless delegation after its revoke");
      const nobody = await typed(ctx, "cli-revoke-nobody", "enclavis-connect delegate revoke \"Nobody\"", 1);
      if (!nobody.err.includes("No live delegation is labelled \"Nobody\"")) fail("The revoke of an unknown label did not say so.", nobody.path);
      const alwaysBefore = expect(await modelCall(ctx, state, "always-before-revoke", state.always), 200, "The Always on delegation before its revoke");
      const alwaysRevoked = await typed(ctx, "cli-revoke-always", "enclavis-connect delegate revoke \"Always on\"");
      const alwaysAfter = expect(await modelCall(ctx, state, "always-after-revoke", state.always), 401, "The Always on delegation after its revoke");
      for (const deadline = Date.now() + 20_000; (await state.browser.text()).includes("Always on") && Date.now() < deadline;) await pause(500);
      for (const deadline = Date.now() + 20_000; (await state.browser.text()).includes("Headless box") && Date.now() < deadline;) await pause(500);
      const laptopBefore = expect(await modelCall(ctx, state, "laptop-before-revoke", state.laptop), 200, "The Laptop delegation before its revoke");
      await state.browser.click("Revoke");
      await state.browser.see("Revoke Laptop?", { name: "no-revoke-confirm" });
      const confirm = await state.browser.shot("revoke-confirm");
      await state.browser.click("Revoke");
      await state.browser.see("“Laptop” can no longer use your models", { name: "no-revoke-toast" });
      const laptopAfter = expect(await modelCall(ctx, state, "laptop-after-revoke", state.laptop), 401, "The Laptop delegation after its revoke in the window");
      for (const deadline = Date.now() + 20_000; /delegations/i.test(await state.browser.text()) && Date.now() < deadline;) await pause(500);
      const gone = await state.browser.shot("models-after-revokes");
      if (/delegations/i.test(await state.browser.text())) fail("The Delegations shelf stayed with no delegations.", gone);
      const listed = await typed(ctx, "list-after-revokes", "enclavis-connect delegate list");
      if (!listed.out.includes("No live delegations.")) fail("The list still shows a delegation.", listed.path);
      return [before, revoked.path, after, nobody.path, alwaysBefore, alwaysRevoked.path, alwaysAfter, laptopBefore, confirm, laptopAfter, gone, listed.path];
    },
  },
  {
    user: "Runs enclavis-connect delegate \"Denied\" --to-file denied.key --no-end. The program tries to approve its own ask, then the owner presses Decline in the window.",
    see: "The window shows Connect's words: Let “Denied” use your models until you revoke it. The program's own approve is refused as window only, and the ask still waits. After Decline the command says nothing was given and exits 1. No file shows and no delegation is made.",
    run: async (ctx, state) => {
      const file = join(ctx.work, "denied.key");
      const running = typed(ctx, "denied-delegate", `enclavis-connect delegate "Denied" --to-file ${file} --no-end`, 1);
      const shown = await programAskShown(ctx, state, "denied");
      if (shown.ask.lines?.[0] !== "Let “Denied” use your models until you revoke it") fail("The window did not show: Let “Denied” use your models until you revoke it", shown.path);
      const self = await ctx.check("self-approve", `enclavis-connect control browser_access.change commit '${JSON.stringify({ op: "approve", askId: shown.ask.askId })}'`, ["This needs the Connect window"], { code: 1 });
      const still = await programAskShown(ctx, state, "denied-still");
      if (still.ask.askId !== shown.ask.askId) fail("The ask changed after the program tried to approve it.", still.path);
      const declined = await asWindow(ctx, state.seat, "browser_access.change", "commit", { op: "decline", askId: shown.ask.askId });
      const decline = ctx.save("denied-decline.txt", `decline answered ${declined.status}\n${declined.text}`);
      if (declined.status !== 200) fail("The window's Decline was refused.", decline);
      const ended = await running;
      if (!ended.err.includes("You declined, so Connect gave nothing.")) fail("The command did not say nothing was given.", ended.path);
      const files = ctx.save("denied-file.txt", `denied.key exists: ${existsSync(file)}\n`);
      if (existsSync(file)) fail("A declined delegation wrote a file.", files);
      const listed = await delegations(ctx, "list-after-decline");
      if (listed.labels.length !== 0) fail("A declined delegation was made.", listed.path);
      return [shown.path, self.path, still.path, decline, ended.path, files, listed.path];
    },
  },
  {
    user: "Looks through the run folder's evidence and Connect's log for any credential.",
    see: "No credential shows anywhere. The same search finds the label Laptop, so it reads those files.",
    run: async (ctx) => {
      const files = [...readdirSync(ctx.evidence).filter((name) => name.endsWith(".txt")).map((name) => join(ctx.evidence, name)), join(ctx.dir, "daemon.log")];
      const texts = files.map((path) => [path, readFileSync(path, "utf8")]);
      const leaks = texts.filter(([, text]) => secrets.some(([secret]) => text.includes(secret))).map(([path]) => path);
      const found = texts.filter(([, text]) => text.includes("Laptop")).length;
      const report = ctx.save("credential-search.txt", `searched ${texts.length} files for ${secrets.length} credentials\nfiles holding a credential: ${leaks.length}\n${leaks.join("\n")}\nfiles holding the label "Laptop": ${found}\n`);
      if (secrets.length !== 3) fail("The journey did not keep all three credentials to search for.", report);
      if (leaks.length > 0) fail("A credential shows in the run folder.", report, leaks);
      if (found === 0) fail("The search did not find the label, so it did not read the files.", report);
      return report;
    },
  },
];
