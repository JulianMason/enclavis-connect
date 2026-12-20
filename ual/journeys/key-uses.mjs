// Key uses: each time Connect puts a key from Enclavis or a leased token on a call, it keeps one row: whose key, which
// service, when, where (this computer), who ran the call, the tool and how it was answered. Never a value. The
// team cloud pages them with activity.key_uses by cursor, as it pages Brain's changes; the member's own Enclavis web
// may not ask. Activity in Connect says each use in plain words. The setup is keys-in-connect's: three keys stored
// from the web and read once each by OpenCode, and a CRM offered by the cloud and read twice with a lease.
import { fail } from "../lib/scratch.mjs";
import { beforeStart as keysBeforeStart, cloud, secretsOf, steps as keys, web } from "./keys-in-connect.mjs";

export const title = "Key uses from Enclavis, paged by the team cloud";
export const needs = ["opencode"];
export const beforeStart = keysBeforeStart;

const fields = "action,at,connectionId,service,status,where,who";

export const steps = [
  ...keys.slice(0, 7),
  {
    user: "The team cloud sends activity.key_uses with no cursor and a limit of 2, then again with each next it got, until a page comes back empty.",
    see: "Three pages hold the five uses in order: Acme Books, Weatherly and Ledgerly once each, then the CRM twice. Each names its connection, service, time, where (computer), who (OpenCode), the tool (catalogue.fetch) and the status 200. Every next is past the last, the empty page keeps the cursor, and no page holds a key, token or stand in.",
    run: async (ctx, state) => {
      const pages = [];
      let after = null;
      for (let page = 1; page <= 5; page += 1) {
        const got = await cloud(ctx, state, `key-uses-page-${page}`, "activity.key_uses", "query", { after, limit: 2 });
        pages.push(got);
        if (got.status !== 200 || typeof got.body?.next !== "string" || !Array.isArray(got.body.uses)) fail("activity.key_uses did not answer a page with uses and next.", got.path);
        if (got.body.uses.length === 0) { if (got.body.next !== (after ?? "0")) fail("The empty page moved the cursor.", got.path); break; }
        if (after !== null && !(Number(got.body.next) > Number(after))) fail("The cursor did not advance.", got.path);
        after = got.body.next;
      }
      const paths = pages.map((page) => page.path);
      const uses = pages.flatMap((page) => page.body.uses);
      if (pages.map((page) => page.body.uses.length).join() !== "2,2,1,0") fail("The five uses did not come as pages of 2, 2, 1 and an empty one.", ...paths);
      if (uses.map((use) => use.service).join() !== "acme-books,weatherly,ledgerly,crm,crm") fail("The uses are not the three keys and the two CRM reads, in order.", ...paths);
      if (uses.some((use) => Object.keys(use).sort().join() !== fields || use.where !== "computer" || use.who !== "OpenCode" || use.status !== "200" || use.action !== "catalogue.fetch" || Number.isNaN(Date.parse(use.at)))) fail("A use does not name exactly its connection, service, time, where, who, the tool and its status.", ...paths);
      if (uses.map((use) => use.connectionId).join() !== "conn_ual_ana_acme_key,conn_ual_ana_weather_key,conn_ual_ana_ledger_key,conn_ual_ana_crm,conn_ual_ana_crm") fail("A use does not name its Enclavis connection.", ...paths);
      const sent = JSON.stringify(pages.map((page) => page.body));
      if (sent.includes("exsec2_") || Object.values(secretsOf(state)).some((secret) => sent.includes(secret))) fail("A page holds a key, a token or a stand in.", ...paths);
      return paths;
    },
  },
  {
    user: "The member's Enclavis web sends activity.key_uses.",
    see: "Connect refuses it with 403 connect_local_only: only the team cloud reads key uses.",
    run: async (ctx, state) => {
      const refused = await web(ctx, state, "web-asks-key-uses", "activity.key_uses", "query", { after: null, limit: 2 });
      if (refused.status !== 403 || refused.body?.error !== "connect_local_only") fail("The member's web could read key uses.", refused.path);
      return refused.path;
    },
  },
  {
    user: "Types: enclavis-connect log",
    see: "Activity says OpenCode used Acme Books key, Weatherly key and Ledgerly key from Enclavis, and ana@example.com from Enclavis twice, in the words the team cloud uses for its own. No value.",
    run: async (ctx, state) => {
      const log = await ctx.check("activity", "enclavis-connect log --limit 80", ["Used Acme Books key from Enclavis", "Used Weatherly key from Enclavis", "Used Ledgerly key from Enclavis", "Used ana@example.com from Enclavis"]);
      const used = log.out.split("\n").filter((line) => line.includes("Used ") && line.includes("from Enclavis"));
      if (used.length < 5 || used.some((line) => !line.includes("OpenCode"))) fail("Activity does not say OpenCode used each key and token.", log.path);
      if (log.out.includes("exsec2_") || Object.values(secretsOf(state)).some((secret) => log.out.includes(secret))) fail("Activity shows a secret.", log.path);
      return log.path;
    },
  },
  keys.at(-1),
];
