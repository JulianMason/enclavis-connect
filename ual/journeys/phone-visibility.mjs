import { lstatSync, realpathSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";
import { beforeStart as prepareDelegated } from "./phone-files.mjs";
import { seedSession } from "./phone-remote.mjs";
import { delegatedModel as model, delegationProvider, journeyModel } from "../lib/delegation.mjs";
import { both, home, pause, phoneSteps, rows, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone: find the right agent on a narrow screen";
export const needs = ["opencode", "codex"];

const route = `${delegationProvider}/${model}`;
const query = "Marigold";
const past = `${query} garden notes for the first week of spring. Reply with only the uppercase spelling of ${query}. Do not use tools.`;
const picker = 'select[data-slot=enclavis-harness-filter][aria-label="Agent"]';
const search = "[data-slot=home-session-search-field] input";
const result = "[data-component=home-session-search-row]";
const labels = { all: "All agents", opencode: "OpenCode", codex: "Codex" };

export const beforeStart = async ctx => {
  const { env, home, work, data, bin, dir } = ctx;
  const url = process.env.UAL_DELEGATION_URL;
  if (process.env.UAL_ZEN_MODEL || journeyModel.provider !== delegationProvider || journeyModel.id !== model ||
      !ctx.delegatedModels?.includes(route) || !/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}\/v1$/.test(url ?? "") || !URL.canParse(url)) {
    fail(`Expected verified ${route} for OpenCode and Codex.`);
  }
  if (env.ENCLAVIS_CONNECT_HEADLESS !== "on" || home === userInfo().homedir || env.HOME !== home ||
      env.ENCLAVIS_CONNECT_DATA_DIR !== data || env.ENCLAVIS_CONNECT_SOCKET || env.CODEX_HOME ||
      home !== join(dir, "home") || work !== join(home, "work") || data !== join(dir, "data") ||
      bin !== join(dir, "bin") || env.PATH.split(":")[0] !== bin || env.XDG_CONFIG_HOME !== join(home, ".config") ||
      [home, work, data, bin, join(home, ".codex")].some(path => realpathSync(path) !== path)) {
    fail("Expected an isolated scratch Connect and Codex home.");
  }
  if (!lstatSync(join(bin, "codex"), { throwIfNoEntry: false })?.isFile()) {
    fail("Expected the scratch Codex delegation wrapper.");
  }
  await prepareDelegated(ctx);
};

// The same link the phone uses must return a completed delegated reply for each visible session.
const repliesFor = (browser, id) => browser.evaluate(`(async () => {
  const response = await fetch('/api/session/' + encodeURIComponent(${JSON.stringify(id)}) + '/message');
  if (!response.ok) return null;
  return (await response.json()).data.filter(row => row.type === 'assistant').map(row => ({
    route: row.model?.providerID + '/' + row.model?.id, completed: !!row.time?.completed && !row.error
  }));
})()`);

const pick = async (browser, value) => {
  const changed = await browser.evaluate(`(() => {
    const select = document.querySelector('${picker}');
    if (!select || select.disabled) return false;
    select.value = '${value}';
    return select.dispatchEvent(new Event('change', { bubbles: true }));
  })()`);
  if (!changed) fail(`Could not select ${labels[value]}.`, await browser.shot("no-picker"));
};

// Inspect the actual buttons, including rows that might have lost their logo. A long title
// may ellipsize, but the agent name must remain readable and separate from the title.
const checkList = async (ctx, { browser, ids }, selected, width, name) => {
  const expected = selected === "all" ? needs : [selected];
  let view;
  for (const until = Date.now() + 15_000; Date.now() < until; await pause(250)) {
    view = await browser.evaluate(`(() => {
      const select = document.querySelector('${picker}');
      if (!select) return null;
      const box = select.getBoundingClientRect();
      const fits = b => b.width > 0 && b.height > 0 && b.left >= 0 && b.right <= innerWidth && b.top >= 0 && b.bottom <= innerHeight;
      const reachable = (node, b) => node.contains(document.elementFromPoint(b.x + b.width / 2, b.y + b.height / 2));
      const buttons = [...document.querySelectorAll('[data-component=home-session-row]')].filter(node => node.getClientRects().length);
      return {
        width: innerWidth, scroll: document.documentElement.scrollWidth, selected: select.value,
        choices: [...select.options].map(option => [option.value, option.disabled ? null : option.text]),
        picker: !select.disabled && fits(box) && box.height >= 44 && box.width >= 160 && reachable(select, box),
        rows: buttons.map(button => {
          const logo = button.querySelector('[data-slot=enclavis-harness-logo]');
          const label = button.querySelector('[data-component=home-session-project-name]');
          const title = button.querySelector('[data-component=home-session-title]');
          const b = button.getBoundingClientRect();
          return { id: logo?.dataset.session, agent: logo?.dataset.harness, label: label?.innerText,
            fits: !!(logo && label && title?.innerText && fits(b) && reachable(button, b) && b.top >= box.bottom &&
              [logo, title, label].every(node => fits(node.getBoundingClientRect())) &&
              (title.getBoundingClientRect().bottom <= label.getBoundingClientRect().top ||
                title.getBoundingClientRect().right <= label.getBoundingClientRect().left) && label.scrollWidth <= label.clientWidth + 1) };
        })
      };
    })()`);
    if (view?.width === width && view.scroll <= width && view.picker && view.selected === selected &&
        view.choices.length === 3 && Object.entries(labels).every(([id, label]) => view.choices.some(([key, text]) => key === id && text === label)) &&
        view.rows.length === expected.length &&
        expected.every(agent => view.rows.some(row => row.fits && row.agent === agent && row.id === ids[agent] && row.label === labels[agent]))) {
      return [ctx.save(`${name}.json`, JSON.stringify(view, null, 2)), ...await both(browser, name)];
    }
  }
  fail(`Wrong sessions or cramped layout for ${labels[selected]} at ${width}px.`,
    ctx.save(`${name}.json`, JSON.stringify(view ?? null, null, 2)), await browser.shot(name));
};

export const steps = [
  {
    setup: `Make one real OpenCode and one real Codex session in the scratch project on ${route}.`,
    run: async (ctx, state) => {
      const first = await seedSession(ctx, route, held => {
        const provider = held.provider?.[delegationProvider];
        const card = provider?.models?.[model];
        if (!card) fail(`Missing scratch provider for ${route}.`);
        return { ...held, enabled_providers: [delegationProvider], provider: { [delegationProvider]: { ...provider, models: { [model]: card } } } };
      });
      const listed = await ctx.check("opencode-id", "opencode session list --format json");
      const sessions = JSON.parse(listed.out);
      const open = sessions[0]?.id;
      if (sessions.length !== 1 || typeof open !== "string" || !/^ses_[\w-]+$/.test(open)) fail("Expected one scratch OpenCode session.", listed.path);

      // As in shared-native, bind the phone to the native thread before reading any UI rows.
      const codex = await ctx.check("codex-session", `codex exec --skip-git-repo-check --sandbox read-only --json -c model_provider=${delegationProvider} -m '${journeyModel.id}' '${past}'`, [], { timeoutMs: 180_000 });
      const events = codex.out.trim().split("\n").map(line => JSON.parse(line));
      const starts = events.filter(row => row.type === "thread.started");
      const thread = starts[0]?.thread_id;
      const answer = events.findLast(row => row.type === "item.completed" && row.item?.type === "agent_message")?.item.text;
      if (starts.length !== 1 || typeof thread !== "string" || !/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(thread) ||
          events.some(row => row.type === "error" || row.type === "turn.failed") || !events.some(row => row.type === "turn.completed") ||
          answer?.trim() !== query.toUpperCase()) fail("Expected the exact delegated reply in one native Codex thread.", codex.path);
      state.ids = { opencode: `ses.opencode.${open}`, codex: `ses.codex.${thread}` };
      return [first, listed.path, codex.path];
    },
  },
  ...phoneSteps,
  {
    user: "Confirm the phone on the Mac and open All projects.",
    see: "OpenCode and Codex each have their own session, name and logo. Both replies came from the delegated model.",
    run: async (ctx, state) => {
      const { browser } = state;
      const confirmed = await ctx.check("phone-confirm", `enclavis-connect devices phone confirm ${state.code} --confirm`, "The phone is paired");
      await browser.see("All projects", { timeoutMs: 60_000 });
      let list;
      for (const until = Date.now() + 60_000; Date.now() < until; await pause(300)) {
        list = await rows(browser);
        if (needs.every(agent => list.some(row => row.harness === agent))) break;
      }
      const proof = ctx.save("agents.json", JSON.stringify(list, null, 2));
      if (list.length !== 2 || !list.some(row => row.harness === "opencode" && row.logo === "svg") ||
          !list.some(row => row.harness === "codex" && row.logo.includes("openai.svg") && row.text.includes(query))) {
        fail("Expected the OpenCode and Codex sessions with their own logos.", proof, await browser.shot("missing-agent"));
      }
      const evidence = [confirmed.path, proof];
      for (const { harness, session } of list) {
        if (session !== state.ids[harness]) fail(`The ${harness} row does not match the native session.`, proof);
        const replies = await repliesFor(browser, session);
        evidence.push(ctx.save(`${harness}-replies.json`, JSON.stringify(replies ?? null)));
        if (!replies?.length || replies.some(reply => !reply.completed || reply.route !== route)) fail(`Expected ${route} for ${harness}.`, evidence);
      }
      return [...evidence, ...await checkList(ctx, state, "all", 390, "all-agents")];
    },
  },
  {
    user: `At 320px, choose OpenCode and search for the Codex title “${query}”.`,
    see: "Only OpenCode remains. Search reports no matches for the hidden Codex session.",
    run: async (ctx, state) => {
      const { browser } = state;
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 568, deviceScaleFactor: 2, mobile: true });
      const all = await checkList(ctx, state, "all", 320, "narrow");
      await pick(browser, "opencode");
      const filtered = await checkList(ctx, state, "opencode", 320, "opencode-only");
      await tap(browser, search);
      await browser.send("Input.insertText", { text: query });
      await browser.see(`No sessions found for ${query}`);
      if ((await rows(browser)).some(row => row.harness === "codex" || row.session === state.ids.codex)) fail("Search leaked Codex.", await browser.shot("codex-leak"));
      const empty = await browser.shot("filtered-search");
      await tap(browser, "[data-slot=home-session-search-field] button[aria-label='Search sessions']");
      return [...all, ...filtered, empty];
    },
  },
  {
    user: "Switch to Codex, repeat the search, open the result, return Home and choose All agents.",
    see: "The Codex result opens the original thread. Home keeps Codex selected until All agents restores both sessions.",
    run: async (ctx, state) => {
      const { browser } = state;
      await pick(browser, "codex");
      const filtered = await checkList(ctx, state, "codex", 320, "codex-only");
      await tap(browser, search);
      await browser.send("Input.insertText", { text: query });
      const match = `${result} [data-harness=codex]`;
      for (const until = Date.now() + 20_000; Date.now() < until; await pause(250)) {
        if (await browser.evaluate(`!!document.querySelector('${match}')`)) break;
      }
      const found = await browser.evaluate(`(() => {
        const hits = document.querySelectorAll('${result}');
        if (hits.length !== 1) return false;
        const hit = hits[0];
        const label = hit.querySelector('[data-component=home-session-project-name]');
        const box = hit.getBoundingClientRect();
        return hit.querySelector('[data-harness=codex]')?.dataset.session === ${JSON.stringify(state.ids.codex)} &&
          hit.querySelector('[data-component=home-session-title]')?.innerText.includes('${query}') &&
          label?.innerText === 'Codex' && label.clientWidth > 0 && label.scrollWidth <= label.clientWidth + 1 &&
          box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight;
      })()`);
      const hit = await browser.shot("codex-result");
      if (!found) fail("Expected one labeled Codex result for the original session.", hit);
      await tap(browser, match);
      await browser.see(past);
      await browser.see(query.toUpperCase());
      await browser.see(model);
      const thread = await browser.shot("codex-thread");
      if (!await browser.evaluate(`document.querySelector('[data-slot=enclavis-harness-model]')?.innerText.trim() === '${model}'`)) {
        fail(`The Codex composer did not show ${model}.`, thread);
      }
      await home(browser);
      const kept = await checkList(ctx, state, "codex", 320, "codex-return");
      await pick(browser, "all");
      return [...filtered, hit, thread, ...kept, ...await checkList(ctx, state, "all", 320, "restored")];
    },
  },
];
