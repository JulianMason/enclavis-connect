// Logins from Firefox: Connect reads logins.json and key4.db in the person's Firefox profiles. A
// profile with a primary password asks for it once, and Connect keeps it nowhere.
import { randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";
import { fail } from "../lib/scratch.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Logins from Firefox";
export const needs = [];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Regular files only: the data folder also holds the control socket.
const files = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(folder, entry.name)) : entry.isFile() ? [join(folder, entry.name)] : []);

/** NSS's own tools write key4.db and seal each value as Firefox does. UAL_NSS names their folder. */
const nss = (name) => {
  const folder = process.env.UAL_NSS ?? "/opt/homebrew/opt/nss/bin";
  const path = join(folder, name);
  try { statSync(path); } catch { fail(`NSS's ${name} is not installed. Install nss, or name its folder with UAL_NSS.`); }
  return path;
};
const run = (program, args) => {
  const ran = spawnSync(program, args, { encoding: "utf8" });
  if (ran.status !== 0) fail(`${program} ${args[0]} failed: ${ran.stderr}`);
  return ran;
};

/** A Firefox profile folder with its key4.db, sealed under the primary password when there is one. */
const makeProfile = (ctx, folder, primaryPassword) => {
  mkdirSync(folder, { recursive: true });
  const pwfile = join(ctx.dir, `nss-${randomBytes(4).toString("hex")}`);
  writeFileSync(pwfile, `${primaryPassword ?? ""}\n`, { mode: 0o600 });
  run(nss("certutil"), primaryPassword === undefined ? ["-N", "-d", `sql:${folder}`, "--empty-password"] : ["-N", "-d", `sql:${folder}`, "-f", pwfile]);
  const seal = (text) => {
    const out = join(ctx.dir, `sealed-${randomBytes(4).toString("hex")}`);
    run(nss("sdrtest"), ["-d", `sql:${folder}`, ...(primaryPassword === undefined ? [] : ["-f", pwfile]), "-t", text, "-a", "-m", "aes", "-o", out]);
    return readFileSync(out, "utf8").replace(/\s+/g, "");
  };
  const logins = [];
  const write = () => {
    const temporary = join(folder, "logins.json.tmp");
    writeFileSync(temporary, JSON.stringify({ nextId: logins.length + 1, logins, potentiallyVulnerablePasswords: [], dismissedBreachAlertsByLoginGUID: {}, version: 3 }));
    renameSync(temporary, join(folder, "logins.json"));
  };
  /** Saves one login as Firefox does: the whole logins.json written again and moved into place. */
  const save = (origin, username, password) => {
    const now = Date.now();
    logins.push({ id: logins.length + 1, hostname: origin, httpRealm: null, formSubmitURL: origin, usernameField: "username", passwordField: "password", encryptedUsername: seal(username), encryptedPassword: seal(password), guid: `{${randomUUID()}}`, encType: 1, timeCreated: now, timeLastUsed: now, timePasswordChanged: now, timesUsed: 1, syncCounter: 0, everSynced: false, encryptedUnknownFields: null });
    write();
  };
  return { save };
};

export const steps = [
  {
    setup: "The person's Firefox, in the scratch HOME, has two profiles. default-release keeps 2 logins. Work keeps 1 login behind a primary password.",
    run: async (ctx, state) => {
      const root = join(ctx.home, "Library", "Application Support", "Firefox");
      state.primaryPassword = `Fx${randomBytes(6).toString("hex")}`;
      state.personal = makeProfile(ctx, join(root, "Profiles", "k3v9q2.default-release"));
      state.personal.save("https://example.com", "ada", randomBytes(12).toString("hex"));
      state.personal.save("https://shop.example.org", "ada@example.com", randomBytes(12).toString("hex"));
      state.work = makeProfile(ctx, join(root, "Profiles", "p7x2m4.Work"), state.primaryPassword);
      state.work.save("https://intranet.example.net", "kemi", randomBytes(12).toString("hex"));
      writeFileSync(join(root, "profiles.ini"), "[Profile1]\nName=Work\nIsRelative=1\nPath=Profiles/p7x2m4.Work\n\n[Profile0]\nName=default-release\nIsRelative=1\nPath=Profiles/k3v9q2.default-release\nDefault=1\n\n[General]\nStartWithLastProfile=1\nVersion=2\n");
      return ctx.save("setup.txt", `${root}\nprofiles: default-release (2 logins), Work (1 login, primary password set)\nfiles: profiles.ini, logins.json, key4.db, cert9.db written by NSS certutil and sdrtest\n`);
    },
  },
  {
    user: "Types: enclavis-connect logins create --confirm, then enclavis-connect logins unlock --confirm",
    see: "Logins is set up and unlocked.",
    run: async (ctx) => {
      const typed = await ctx.type("enclavis-connect logins create --confirm", { timeoutMs: 300_000 });
      const answer = (() => { try { return JSON.parse(typed.out); } catch { return {}; } })();
      const made = ctx.save("logins-create.txt", `$ ${typed.line}\nexit ${typed.code}\n${JSON.stringify({ ...answer, recoveryKit: answer.recoveryKit ? "[shown once, not kept here]" : undefined }, null, 2)}\n--- stderr\n${typed.err}`);
      if (typed.code !== 0 || !answer.recoveryKit) fail("Logins was not set up.", made);
      return [made, (await ctx.check("logins-unlock", "enclavis-connect logins unlock --confirm", "\"state\": \"unlocked\"")).path];
    },
  },
  {
    user: "Opens the Connect window, goes to Logins and presses Find my logins.",
    see: "\"Firefox, default-release profile\" with 2 logins and \"Firefox, Work profile\" with 1 login, each with the Firefox logo and a tick.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Logins");
      await state.browser.click("Find my logins");
      await state.browser.see(/Firefox, default-release profile\s*\n?\s*2 logins/, { name: "no-firefox-personal", timeoutMs: 30_000 });
      await state.browser.see(/Firefox, Work profile\s*\n?\s*1 login/, { name: "no-firefox-work" });
      const ticks = await state.browser.evaluate(`["Firefox, default-release profile", "Firefox, Work profile"].map((label) => document.querySelector('[aria-label="Import ' + label + '"]')?.getAttribute("data-state"))`);
      const logos = await state.browser.evaluate(`document.querySelectorAll('.logins-sources [style*="firefoxbrowser.svg"]').length`);
      const shot = await state.browser.shot("found-firefox");
      if (ticks.some((tick) => tick !== "checked")) fail(`Not every Firefox row was ticked: ${ticks.join(", ")}.`, shot);
      if (logos < 2) fail(`Only ${logos} Firefox rows show the Firefox logo.`, shot);
      return [link, shot];
    },
  },
  {
    user: "Imports both ticked profiles. On a headless Connect the person types: enclavis-connect logins import-from <both profiles> --confirm",
    see: "2 logins come in from default-release. Work is not imported, and Connect asks for its primary password.",
    run: async (ctx, state) => {
      const found = await ctx.check("logins-find", "enclavis-connect logins find", "\"sources\"");
      const sources = JSON.parse(found.out).sources;
      state.personalId = sources.find((source) => source.label === "Firefox, default-release profile")?.id;
      state.workId = sources.find((source) => source.label === "Firefox, Work profile")?.id;
      if (!state.personalId || !state.workId) fail("Find did not list both Firefox profiles.", found.path);
      const ran = await ctx.check("logins-import", `enclavis-connect logins import-from '${state.personalId}' '${state.workId}' --confirm`, [/"logins": 2,/, /"duplicates": 0/, "Firefox has a primary password. Enter it to import", /"primaryPassword": true/]);
      await state.browser.see("2 logins. Kept in sync.", { name: "no-kept-in-sync" });
      await state.browser.see("shop.example.org", { name: "no-firefox-logins" });
      return [found.path, ran.path, await state.browser.shot("imported-firefox")];
    },
  },
  {
    user: "Enters a wrong primary password for Work, then the right one. On a headless Connect: enclavis-connect logins import-from <Work> --primary-password-stdin --confirm, with the password on standard input.",
    see: "The wrong one says \"That is not the Firefox primary password\". The right one imports 1 login.",
    run: async (ctx, state) => {
      const line = `enclavis-connect logins import-from '${state.workId}' --primary-password-stdin --confirm`;
      const wrong = await ctx.check("logins-import-wrong", line, ["That is not the Firefox primary password", /"logins": 0,/], { input: "not-the-password\n" });
      const right = await ctx.check("logins-import-work", line, [/"logins": 1,/, /"duplicates": 0/], { input: `${state.primaryPassword}\n` });
      if ([wrong, right].some((typed) => (typed.out + typed.err).includes(state.primaryPassword))) fail("The answer showed the primary password.", right.path);
      await state.browser.see("intranet.example.net", { name: "no-work-login", timeoutMs: 30_000 });
      return [wrong.path, right.path, await state.browser.shot("imported-work")];
    },
  },
  {
    user: "Saves a new login in Firefox's default-release profile for new.example.net, and presses nothing in Connect.",
    see: "new.example.net shows in Connect's saved logins. Activity says \"Added 1 login from Firefox: new.example.net\".",
    run: async (ctx, state) => {
      state.personal.save("https://new.example.net", "nia", randomBytes(12).toString("hex"));
      await state.browser.see("new.example.net", { name: "no-synced-login", timeoutMs: 30_000 });
      const shot = await state.browser.shot("synced-firefox");
      const deadline = Date.now() + 30_000;
      for (;;) {
        const typed = await ctx.type("enclavis-connect log --limit 30");
        if (typed.out.includes("Added 1 login from Firefox: new.example.net")) return [shot, ctx.save("activity-added.txt", `$ enclavis-connect log --limit 30\n${typed.out}`)];
        if (Date.now() > deadline) fail("Activity did not show the added Firefox login.", shot, ctx.save("activity-added-missing.txt", typed.out));
        await pause(1_000);
      }
    },
  },
  {
    setup: "Afterwards: Activity names each read by counts. No Activity row, daemon log or file in Connect's data folder holds the primary password.",
    run: async (ctx, state) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 60", ["Read 2 logins from Firefox, default-release profile.", "Read 1 login from Firefox, Work profile.", "Could not read Firefox, Work profile."]);
      const holding = [...files(ctx.data), join(ctx.dir, "daemon.log")].filter((path) => statSync(path).size < 256 * 1024 * 1024 && readFileSync(path).includes(state.primaryPassword)).map((path) => path.slice(ctx.dir.length + 1));
      const scanned = ctx.save("primary-password-bytes.txt", holding.length === 0 ? "No file in Connect's data folder or log holds the primary password.\n" : `Files that hold the primary password:\n${holding.join("\n")}\n`);
      if (log.out.includes(state.primaryPassword) || holding.length > 0) fail("Connect kept the Firefox primary password.", log.path, scanned);
      return [log.path, scanned];
    },
  },
];
