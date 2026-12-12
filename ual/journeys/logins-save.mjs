// A harness saves a new login straight into Logins: the person asks OpenCode, in plain words, to
// keep the login it just made. Connect keeps the password in the vault and nowhere else.
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Harness saves a login";
export const needs = ["opencode"];

const model = process.env.UAL_ZEN_MODEL ?? "opencode/big-pickle";
const password = `Kp${randomBytes(9).toString("hex")}`;
const ask = `I just signed up at https://shop.example.com with the user name ada and the password ${password}. Use the Enclavis Connect tool Save a login to keep it in Logins. Then tell me if it was saved.`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
// Regular files only: the data folder also holds the control socket.
const files = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(folder, entry.name)) : entry.isFile() ? [join(folder, entry.name)] : []);

export const steps = [
  {
    setup: "Connect has a model and OpenCode is attached. Logins is set up and unlocked.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      const evidence = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      const typed = await ctx.type("enclavis-connect logins create --confirm", { timeoutMs: 300_000 });
      if (typed.code !== 0 || !typed.out.includes("\"recoveryKit\"")) fail("Logins was not set up.", ctx.save("logins-create.txt", `exit ${typed.code}\n${typed.err}`));
      return [...evidence, (await ctx.check("logins-unlock", "enclavis-connect logins unlock --confirm", "\"state\": \"unlocked\"")).path];
    },
  },
  {
    user: `Types: opencode run -m ${model} "I just signed up at https://shop.example.com ... Use the Enclavis Connect tool Save a login ..."`,
    see: "OpenCode saves the login through Connect and says it was saved. If Connect asks first, the person allows it once.",
    run: async (ctx, state) => {
      const asking = ctx.type(`opencode run --print-logs -m ${model} "${ask}"`, { timeoutMs: 420_000 });
      const evidence = [];
      for (let done; !done;) {
        done = await Promise.race([asking, pause(2_000).then(() => undefined)]);
        if (done) break;
        const status = await ctx.type("enclavis-connect status");
        const waiting = JSON.parse(status.out || "{}").pendingApprovals?.find((each) => each.card?.tool === "Save a login");
        if (!waiting) continue;
        const card = ctx.save("approval-card.txt", `${JSON.stringify(waiting.card, null, 2)}\n`);
        if (JSON.stringify(waiting).includes(password)) fail("The approval card showed the password.", card);
        const { invocationId, continuationId } = waiting;
        evidence.push(card, (await ctx.check("allow-once", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "approve" })}' --confirm`, "\"completed\"")).path);
      }
      const done = await asking;
      const path = ctx.save("opencode-answer.txt", `$ opencode run -m ${model} "<ask with the new password>"\nexit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err.split("\n").filter((line) => !line.includes(password)).join("\n")}`);
      if (done.code !== 0) fail(`OpenCode ended with exit ${done.code}.`, path);
      if (!/saved/i.test(done.out)) fail("OpenCode did not say the login was saved.", path);
      return [...evidence, path];
    },
  },
  {
    user: "Opens Logins in the Connect window.",
    see: "shop.example.com is in the saved logins.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      await state.browser.click("Logins");
      await state.browser.see("shop.example.com", { name: "no-saved-login" });
      return [link, await state.browser.shot("saved-login")];
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity shows OpenCode's Save a login call as done. No row shows the password.",
    run: async (ctx) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 10", /OpenCode {2}\| {2}Save a login {2}\| {2}Logins {2}\| {2}done/);
      if ((log.out + log.err).includes(password)) fail("Activity showed the password.", log.path);
      return log.path;
    },
  },
  {
    setup: "Afterwards: Connect's stored request for the call keeps the login, the site and the method, never the password. No file in Connect's data folder, the database, its log and its shared memory file included, holds the password's bytes.",
    run: async (ctx) => {
      const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
      let stored;
      try { stored = database.prepare("SELECT request_inline AS request FROM invocation_requests").all().map((row) => row.request); } finally { database.close(); }
      const saved = ctx.save("stored-requests.txt", `${stored.map((request) => request.includes(password) ? "[holds the password]" : request).join("\n")}\n`);
      if (stored.some((request) => request.includes(password))) fail("A stored request still holds the password.", saved);
      if (!stored.some((request) => request.includes("\"method\":\"SAVE\""))) fail("No stored request names the saved login.", saved);
      const holding = (folder) => files(folder).filter((path) => statSync(path).size < 256 * 1024 * 1024 && readFileSync(path).includes(password)).map((path) => path.slice(folder.length + 1));
      // The scan must see the bytes where they are known to be: a canary file, and OpenCode's own session store, which keeps the code the model wrote.
      const canary = join(ctx.dir, "canary");
      mkdirSync(canary, { recursive: true });
      writeFileSync(join(canary, "written.bin"), Buffer.concat([randomBytes(64), Buffer.from(password), randomBytes(64)]));
      const control = { canary: holding(canary), opencode: holding(join(ctx.home, ".local/share/opencode")) };
      // Connect empties its log once the call ends; give that a few seconds before the scan reads the files.
      const sqlite = ["connect.sqlite", "connect.sqlite-wal", "connect.sqlite-shm"];
      let found = holding(ctx.data);
      for (let tries = 0; found.length > 0 && tries < 20; tries += 1) { await pause(500); found = holding(ctx.data); }
      const present = sqlite.filter((name) => existsSync(join(ctx.data, name))).map((name) => `${name} ${statSync(join(ctx.data, name)).size} bytes`);
      const report = ctx.save("password-bytes.txt", [
        `Positive control, canary file: ${control.canary.length > 0 ? "found" : "NOT found"}`,
        `Positive control, OpenCode session store: ${control.opencode.length > 0 ? `found in ${control.opencode.join(", ")}` : "not found"}`,
        `Connect database files scanned: ${present.join(", ")}`,
        found.length === 0 ? "No file in Connect's data folder holds the password's bytes." : `Files in Connect's data folder that hold the password's bytes:\n${found.join("\n")}`,
      ].join("\n") + "\n");
      if (control.canary.length === 0) fail("The byte scan did not find the canary, so it proves nothing.", report);
      if (!existsSync(join(ctx.data, "connect.sqlite"))) fail("The scan found no Connect database.", report);
      if (found.length > 0) fail("A file in Connect's data folder still holds the password's bytes.", report);
      return [saved, report];
    },
  },
];
