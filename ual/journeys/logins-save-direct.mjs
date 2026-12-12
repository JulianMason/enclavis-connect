// A harness saves a new login straight into Logins with no model in between: OpenCode's side runs
// one program through the connect command line, as OpenCode runs it through Connect's tools. The
// program saves the login, then uses it, which asks the person. After Allow, Connect runs the
// program again from its stored code, and the save inside it must be known, not made twice.
import { createHash, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fail } from "../lib/scratch.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { attach, connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Harness saves a login without a model";
export const needs = ["opencode"];

const password = `Kp${randomBytes(9).toString("hex")}`;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const sha256 = (text) => createHash("sha256").update(text).digest("hex");
// Connect's canonical JSON: keys sorted, no spaces.
const canonical = (value) => Array.isArray(value) ? `[${value.map(canonical).join(",")}]` : value !== null && typeof value === "object" ? `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}` : JSON.stringify(value);
// Regular files only: the data folder also holds the control socket.
const files = (folder) => readdirSync(folder, { withFileTypes: true }).flatMap((entry) => entry.isDirectory() ? files(join(folder, entry.name)) : entry.isFile() ? [join(folder, entry.name)] : []);
const holding = (folder) => files(folder).filter((path) => statSync(path).size < 256 * 1024 * 1024 && readFileSync(path).includes(password)).map((path) => path.slice(folder.length + 1));

/** A loopback site that takes the login as a bearer. It records whether the saved password came, never the value. */
const startSite = () => new Promise((resolve) => {
  const site = { seen: [] };
  const server = createServer((request, response) => {
    const bearer = /^Bearer (.+)$/.exec(request.headers.authorization ?? "")?.[1];
    const right = bearer === password;
    site.seen.push(right ? "saved" : bearer === undefined ? "none" : "other");
    response.writeHead(right ? 200 : 401, { "content-type": "application/json" });
    response.end(JSON.stringify(right ? { user: "ada" } : { error: "not signed in" }));
  });
  server.listen(0, "127.0.0.1", () => {
    site.origin = `http://127.0.0.1:${server.address().port}`;
    site.stop = () => new Promise((done) => server.close(done));
    resolve(site);
  });
});

const rows = (ctx, sql) => {
  const database = new DatabaseSync(join(ctx.data, "connect.sqlite"), { readOnly: true });
  try { return database.prepare(sql).all(); } finally { database.close(); }
};

export const steps = [
  {
    setup: "OpenCode is attached to Connect. Logins is set up and unlocked. A loopback site takes a login as a bearer.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      state.site = await startSite();
      ctx.onStop(() => state.site.stop());
      const evidence = [...await connectModelAndNotes(ctx, state.fixtures), ...await attach(ctx, "opencode")];
      const typed = await ctx.type("enclavis-connect logins create --confirm", { timeoutMs: 300_000 });
      if (typed.code !== 0 || !typed.out.includes("\"recoveryKit\"")) fail("Logins was not set up.", ctx.save("logins-create.txt", `exit ${typed.code}\n${typed.err}`));
      return [...evidence, (await ctx.check("logins-unlock", "enclavis-connect logins unlock --confirm", "\"state\": \"unlocked\"")).path];
    },
  },
  {
    user: "OpenCode runs a program through the connect command line: it saves a new login for the loopback site with Save a login, then uses it with Use a login.",
    see: "The save needs no answer. The use waits for the person, and the program pauses with a request to resume.",
    run: async (ctx, state) => {
      const search = await ctx.check("find-login-tools", "connect search login --as opencode", "Save a login");
      const tools = JSON.parse(search.out);
      const savePath = tools.find((tool) => /save/i.test(tool.path) && /login/i.test(`${tool.path} ${tool.name ?? ""}`))?.path;
      const usePath = tools.find((tool) => /use_login|use a login/i.test(`${tool.path} ${tool.name ?? ""} ${tool.description ?? ""}`) && !/save/i.test(tool.path))?.path;
      if (!savePath || !usePath) fail("connect search did not list Save a login and Use a login.", search.path);
      state.saveInput = { url: `${state.site.origin}/login`, username: "ada", password };
      state.code = [
        `const saved = await catalogue.invoke({ path: ${JSON.stringify(savePath)}, input: ${JSON.stringify(state.saveInput)} });`,
        `const used = await catalogue.invoke({ path: ${JSON.stringify(usePath)}, input: ${JSON.stringify({ login: "127.0.0.1", url: `${state.site.origin}/me` })} });`,
        "return { saved, used };",
        "",
      ].join("\n");
      writeFileSync(join(ctx.work, "save-login.js"), state.code);
      const run = await ctx.check("execute", "connect execute save-login.js --as opencode", "requestId", { code: "any" });
      state.requestId = /\\*"requestId\\*"\s*:\s*\\*"([^"\\]+)/.exec(run.out)?.[1];
      if (!state.requestId) fail("The program did not pause with a request to resume.", run.path);
      if ((run.out + run.err).includes(password)) fail("The answer showed the password.", run.path);
      if (state.site.seen.length > 0) fail("The site was called before the person answered.", run.path);
      return [search.path, run.path];
    },
  },
  {
    user: "Allows the use once from the owner terminal: invocations.resume with --confirm. Then OpenCode's side resumes the request in a second program, as a harness on the code surface must: catalogue.tool({ name: \"resume\", input: { requestId } })",
    see: "The program runs again from its stored code and finishes. It answers with a note, because it used a login. The site gets the saved password once. Logins holds one login for 127.0.0.1, not two, and Activity shows one save.",
    run: async (ctx, state) => {
      const status = await ctx.type("enclavis-connect status");
      const waiting = JSON.parse(status.out || "{}").pendingApprovals?.[0];
      const card = ctx.save("approval-card.txt", `${JSON.stringify(waiting?.card ?? null, null, 2)}\n`);
      if (!waiting) fail("Nothing waited for the person.", card);
      if (JSON.stringify(waiting).includes(password)) fail("The approval card showed the password.", card);
      const { invocationId, continuationId } = waiting;
      const allowed = await ctx.check("allow-once", `enclavis-connect control invocations.resume resume '${JSON.stringify({ invocationId, continuationId, decision: "approve" })}' --confirm`, "\"completed\"");
      writeFileSync(join(ctx.work, "resume.js"), `return await catalogue.tool({ name: "resume", input: { requestId: ${JSON.stringify(state.requestId)} } });\n`);
      // A program that used a login answers with a note in place of its answer; the site shows what the use did.
      const resumed = await ctx.check("resume", "connect execute resume.js --as opencode", ["\"completed\"", "This program used a login, so Connect keeps no copy of its answer."], { code: "any" });
      if ((resumed.out + resumed.err + allowed.out).includes(password)) fail("An answer showed the password.", resumed.path);
      const seen = ctx.save("site-saw.txt", `${state.site.seen.join("\n")}\n`);
      if (state.site.seen.join(",") !== "saved") fail(`The site should get the saved password once. It got: ${state.site.seen.join(", ") || "no call"}.`, seen);
      const logins = await ctx.check("logins-status", "enclavis-connect logins status", "127.0.0.1");
      const kept = (JSON.parse(logins.out).logins ?? []).filter((login) => `${login.title} ${login.site ?? ""}`.includes("127.0.0.1"));
      if (kept.length !== 1) fail(`Logins should hold one login for 127.0.0.1. It holds ${kept.length}.`, logins.path);
      const log = await ctx.check("activity", "enclavis-connect log --limit 20", /OpenCode {2}\| {2}Save a login {2}\| {2}Logins {2}\| {2}done/);
      const saves = log.out.split("\n").filter((line) => /\| {2}Save a login {2}\|/.test(line)).length;
      if (saves !== 1) fail(`Activity should show one save. It shows ${saves}.`, log.path);
      if ((log.out + log.err).includes(password)) fail("Activity showed the password.", log.path);
      return [card, allowed.path, resumed.path, seen, logins.path, log.path];
    },
  },
  {
    setup: "Afterwards: the program's stored code is a note, the save's stored request names the login only, and the save's input digest is keyed. Its plain SHA-256 is not stored anywhere, while the program's own digest still is its plain SHA-256.",
    run: async (ctx, state) => {
      const stored = rows(ctx, "SELECT i.invocation_id AS id, json_extract(i.resource_address, '$.schema') AS kind, json_extract(i.policy_context, '$.loginBinding.method') AS method, i.input_digest AS digest, i.lifecycle_state AS state, r.request_inline AS request FROM invocations i LEFT JOIN invocation_requests r USING (invocation_id) ORDER BY i.created_at");
      const shown = ctx.save("stored-requests.txt", `${stored.map((row) => `${row.kind} ${row.method ?? ""} ${row.state} digest ${row.digest}\n  ${String(row.request ?? "").includes(password) ? "[holds the password]" : String(row.request ?? "").slice(0, 200)}`).join("\n")}\n`);
      if (stored.some((row) => String(row.request ?? "").includes(password))) fail("A stored request still holds the password.", shown);
      const program = stored.find((row) => row.kind === "ConductorAddressV1" && row.digest === sha256(state.code));
      // Positive control: the journey's SHA-256 matches how Connect digests a program, so a plain digest of the save would be found.
      if (!program) fail("No stored program has the plain SHA-256 of the code OpenCode sent, so the digest check proves nothing.", shown);
      if (program.state !== "succeeded" || !/^\/\/ This program has ended\./.test(program.request ?? "")) fail("The ended program's stored code is not the note.", shown);
      const save = stored.find((row) => row.method === "SAVE");
      if (!save || !/"method":"SAVE"/.test(save.request ?? "")) fail("No stored request names the saved login.", shown);
      const plain = sha256(canonical(state.saveInput));
      if (stored.some((row) => row.digest === plain) || rows(ctx, "SELECT invocation_id FROM invocations").some((row) => row.invocation_id === plain)) fail("The save's plain SHA-256 is stored, so a weak password could be guessed from it.", shown);
      return shown;
    },
  },
  {
    setup: "Afterwards: no file in Connect's data folder, the database, its log and its shared memory file included, holds the password's bytes. The same scan finds a canary file and the program file OpenCode's side wrote.",
    run: async (ctx) => {
      const canary = join(ctx.dir, "canary");
      mkdirSync(canary, { recursive: true });
      writeFileSync(join(canary, "written.bin"), Buffer.concat([randomBytes(64), Buffer.from(password), randomBytes(64)]));
      const control = { canary: holding(canary), program: holding(ctx.work) };
      // Connect empties its log once the program ends; give that a few seconds before the scan reads the files.
      let found = holding(ctx.data);
      for (let tries = 0; found.length > 0 && tries < 20; tries += 1) { await pause(500); found = holding(ctx.data); }
      const present = ["connect.sqlite", "connect.sqlite-wal", "connect.sqlite-shm"].filter((name) => existsSync(join(ctx.data, name))).map((name) => `${name} ${statSync(join(ctx.data, name)).size} bytes`);
      const report = ctx.save("password-bytes.txt", [
        `Positive control, canary file: ${control.canary.length > 0 ? "found" : "NOT found"}`,
        `Positive control, OpenCode's program file: ${control.program.length > 0 ? `found in ${control.program.join(", ")}` : "NOT found"}`,
        `Connect database files scanned: ${present.join(", ")}`,
        found.length === 0 ? "No file in Connect's data folder holds the password's bytes." : `Files in Connect's data folder that hold the password's bytes:\n${found.join("\n")}`,
      ].join("\n") + "\n");
      if (control.canary.length === 0 || control.program.length === 0) fail("The byte scan missed a positive control, so it proves nothing.", report);
      if (!existsSync(join(ctx.data, "connect.sqlite"))) fail("The scan found no Connect database.", report);
      if (found.length > 0) fail("A file in Connect's data folder still holds the password's bytes.", report);
      return report;
    },
  },
];
