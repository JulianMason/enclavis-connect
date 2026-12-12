// Logins from Apple Passwords and passkeys: Connect waits for the export the person saves from
// Passwords, imports it and deletes it. Passkeys come in from a Bitwarden JSON export.
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Logins from Apple Passwords and passkeys";
export const needs = [];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const b64 = (bytes) => Buffer.from(bytes).toString("base64url");
const quoted = (value) => `"${String(value).replace(/"/g, "\"\"")}"`;

/** An unencrypted Bitwarden JSON export, as Bitwarden writes it: one login that carries a passkey. */
const bitwardenExport = () => {
  const { privateKey } = generateKeyPairSync("ec", { namedCurve: "P-256" });
  const passkey = {
    credentialId: `b64.${b64(randomBytes(16))}`, keyType: "public-key", keyAlgorithm: "ECDSA", keyCurve: "P-256",
    keyValue: b64(privateKey.export({ format: "der", type: "pkcs8" })), rpId: "passkeys.example.org", userHandle: b64(Buffer.from("kemi")),
    userName: "kemi", counter: "0", rpName: "Passkeys Example", userDisplayName: "Kemi", discoverable: "true", creationDate: new Date().toISOString(),
  };
  return { encrypted: false, folders: [], items: [{
    id: randomUUID(), organizationId: null, folderId: null, type: 1, reprompt: 0, name: "passkeys.example.org", notes: null, favorite: false,
    login: { fido2Credentials: [passkey], uris: [{ match: null, uri: "https://passkeys.example.org" }], username: "kemi", password: randomBytes(12).toString("hex"), totp: null },
    collectionIds: null,
  }] };
};

export const steps = [
  {
    setup: "The scratch HOME has Downloads, Desktop and Documents folders, as a Mac does. A Bitwarden JSON export with one login and its passkey is in ~/work.",
    run: async (ctx, state) => {
      for (const name of ["Downloads", "Desktop", "Documents"]) mkdirSync(join(ctx.home, name), { recursive: true });
      state.bitwarden = join(ctx.work, "bitwarden_export.json");
      writeFileSync(state.bitwarden, JSON.stringify(bitwardenExport(), null, 2), { mode: 0o600 });
      return ctx.save("setup.txt", `folders: Downloads, Desktop, Documents\nBitwarden export: ${state.bitwarden} (one login, one passkey for passkeys.example.org)\n`);
    },
  },
  {
    user: "Types: enclavis-connect logins create --confirm, then enclavis-connect logins unlock --confirm",
    see: "Logins is set up and unlocked.",
    run: async (ctx) => {
      const typed = await ctx.type("enclavis-connect logins create --confirm", { timeoutMs: 300_000 });
      // The recovery kit is the vault's own secret: the evidence keeps only that it came.
      const answer = (() => { try { return JSON.parse(typed.out); } catch { return {}; } })();
      const made = ctx.save("logins-create.txt", `$ ${typed.line}\nexit ${typed.code}\n${JSON.stringify({ ...answer, recoveryKit: answer.recoveryKit ? "[shown once, not kept here]" : undefined }, null, 2)}\n--- stderr\n${typed.err}`);
      if (typed.code !== 0 || !answer.recoveryKit) fail("Logins was not set up.", made);
      return [made, (await ctx.check("logins-unlock", "enclavis-connect logins unlock --confirm", "\"state\": \"unlocked\"")).path];
    },
  },
  {
    user: "Chooses Export from Passwords. On a headless Connect the person types: enclavis-connect logins export passwords --confirm. Then opens Logins in the Connect window.",
    see: "Waiting for the export file, with the steps in Passwords: File, then Export All Passwords. The page says Apple passkeys cannot move on a Mac today.",
    run: async (ctx, state) => {
      const begun = await ctx.check("export-passwords", "enclavis-connect logins export passwords --confirm", "In Passwords, choose File, then Export All Passwords.");
      const link = await openWindow(ctx, state);
      await state.browser.click("Logins");
      await state.browser.see("Waiting for the export file. In Passwords, choose File, then Export All Passwords.", { name: "no-waiting" });
      await state.browser.see("Apple passkeys cannot move to Connect on a Mac today.", { name: "no-apple-note" });
      return [begun.path, link, await state.browser.shot("waiting-for-export")];
    },
  },
  {
    user: "Saves the export from Passwords as Passwords.csv in Downloads, and presses nothing in Connect.",
    see: "\"Imported 2 logins, skipped 0 duplicates. Connect deleted the export file.\" The file is gone, and Activity says so.",
    run: async (ctx, state) => {
      // The file Passwords writes: a plain header and one quoted row per login. Passwords itself and its Touch ID ask stay unproven here.
      const file = join(ctx.home, "Downloads", "Passwords.csv");
      const rows = [["Title", "URL", "Username", "Password", "Notes", "OTPAuth"], ["github.com (ada)", "https://github.com/", "ada", randomBytes(12).toString("hex"), "", ""], ["bank.example.co.uk", "https://bank.example.co.uk/", "ada@example.com", randomBytes(12).toString("hex"), "", ""]];
      writeFileSync(file, `${[rows[0].join(","), ...rows.slice(1).map((row) => row.map(quoted).join(","))].join("\n")}\n`, { mode: 0o600 });
      await state.browser.see("Imported 2 logins, skipped 0 duplicates. Connect deleted the export file.", { name: "no-export-result", timeoutMs: 40_000 });
      const shot = await state.browser.shot("export-imported");
      for (let tries = 0; tries < 20 && existsSync(file); tries += 1) await pause(250);
      const gone = ctx.save("export-file.txt", `${file}\n${existsSync(file) ? "still there" : "deleted"}\n`);
      if (existsSync(file)) fail("Connect left the export file in Downloads.", gone, shot);
      const log = await ctx.check("activity-export", "enclavis-connect log --limit 10", "Imported 2 logins from the Passwords export. Skipped 0 duplicates. Deleted the export file.");
      return [shot, gone, log.path];
    },
  },
  {
    user: "Imports the Bitwarden export with Import a file. On a headless Connect the person types: enclavis-connect logins import ~/work/bitwarden_export.json --confirm",
    see: "One login and one passkey are imported, and the saved logins list passkeys.example.org.",
    run: async (ctx, state) => {
      const typed = await ctx.check("import-bitwarden", "enclavis-connect logins import ~/work/bitwarden_export.json --confirm", [/"logins": 1,/, /"passkeys": 1/]);
      await state.browser.click("Activity");
      await state.browser.click("Logins");
      await state.browser.see("passkeys.example.org", { name: "no-passkey-login" });
      return [typed.path, await state.browser.shot("passkey-imported")];
    },
  },
];
