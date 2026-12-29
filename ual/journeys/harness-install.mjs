// Harness install: a Mac with no OpenCode and no Codex. The Install press on the Harnesses page
// fetches each one from npm, checks it against the pinned record, and puts it in Connect's own
// folder. A package npm sent changed is refused, and nothing is left behind.
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { createServer as createHttpServer, request as plainRequest } from "node:http";
import { createServer as createTlsServer, request as secureRequest } from "node:https";
import { connect } from "node:net";
import { basename, join } from "node:path";
import { fail } from "../lib/scratch.mjs";
import { openWindow } from "../lib/browser.mjs";

export const title = "Harness install";
export const needs = [];

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const registry = "registry.npmjs.org";
const platform = process.platform;
const architecture = process.arch;

/** The record Connect installs from on this computer: the last one in the registry for the platform. */
const pinned = (agentId) => {
  const source = readFileSync(new URL("../../packages/connect/src/agent-access/acquisition-registry.ts", import.meta.url), "utf8");
  const field = (block, name) => new RegExp(`${name}: "([^"]+)"`).exec(block)?.[1];
  const record = (source.match(/\{[^{}]*\}/g) ?? []).filter((block) => field(block, "agentId") === agentId && field(block, "installer") === "official_npm_package" &&
    field(block, "platform") === platform && field(block, "architecture") === architecture).at(-1);
  if (record === undefined) fail(`Connect has no npm record for ${agentId} on ${platform} ${architecture}.`);
  return { version: field(record, "packageVersion"), main: field(record, "packageIdentity") };
};

/**
 * The way out to the internet for scratch Connect. It reads every npm answer and passes it on, and
 * while `tamper` is set it changes one byte of the main package the person is installing. A scratch
 * certificate that only scratch Connect trusts lets it read npm; every other host is passed through.
 */
const startProxy = async (ctx) => {
  const key = join(ctx.dir, "proxy-key.pem"); const cert = join(ctx.dir, "proxy-cert.pem");
  execFileSync("/usr/bin/openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert, "-days", "2",
    "-subj", `/CN=${registry}`, "-addext", `subjectAltName=DNS:${registry}`], { stdio: "ignore" });
  const proxy = { tamper: undefined, changed: [], served: [] };
  const npm = createTlsServer({ key: readFileSync(key), cert: readFileSync(cert) }, (asked, answer) => {
    const changing = proxy.tamper !== undefined && asked.url === proxy.tamper;
    const upstream = secureRequest({ host: registry, path: asked.url, method: asked.method, headers: { ...asked.headers, host: registry } }, (reply) => {
      proxy.served.push(`${reply.statusCode} ${asked.url}${changing ? " (changed)" : ""}`);
      if (!changing) { answer.writeHead(reply.statusCode, reply.headers); reply.pipe(answer); return; }
      const chunks = [];
      reply.on("data", (chunk) => chunks.push(chunk));
      reply.on("end", () => {
        const body = Buffer.concat(chunks);
        body[body.length >> 1] ^= 0xff;
        proxy.changed.push(asked.url);
        answer.writeHead(reply.statusCode, { ...reply.headers, "content-length": String(body.length) });
        answer.end(body);
      });
    });
    upstream.on("error", () => answer.destroy());
    asked.pipe(upstream);
  });
  const server = createHttpServer((asked, answer) => {
    const upstream = plainRequest(asked.url, { method: asked.method, headers: asked.headers }, (reply) => { answer.writeHead(reply.statusCode, reply.headers); reply.pipe(answer); });
    upstream.on("error", () => answer.destroy());
    asked.pipe(upstream);
  });
  server.on("connect", (asked, socket, head) => {
    const [host, port] = asked.url.split(":");
    if (host === registry) { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); socket.unshift(head); npm.emit("connection", socket); return; }
    const onward = connect(Number(port) || 443, host, () => { socket.write("HTTP/1.1 200 Connection Established\r\n\r\n"); onward.write(head); onward.pipe(socket); socket.pipe(onward); });
    onward.on("error", () => socket.destroy());
    socket.on("error", () => onward.destroy());
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  ctx.onStop(() => { server.close(); npm.close(); server.closeAllConnections?.(); });
  Object.assign(ctx.env, { HTTPS_PROXY: `http://127.0.0.1:${server.address().port}`, NODE_EXTRA_CA_CERTS: cert });
  return proxy;
};

const agentRow = async (ctx, name, agentId) => {
  const status = await ctx.check(name, "enclavis-connect control product.status query '{}'");
  return { row: JSON.parse(status.out).product.agentAccess.agents.find((each) => each.agentId === agentId), path: status.path };
};

/** Types the harness name into the search box, then finds the button on that harness's own row. */
const findOnRow = async (browser, name, words) => {
  const box = await browser.evaluate(`(() => { const input = document.querySelector('input[placeholder="Search harnesses"]'); if (!input) return null;
    input.scrollIntoView({ block: "center" }); const b = input.getBoundingClientRect(); return { x: b.x + b.width / 2, y: b.y + b.height / 2 }; })()`);
  if (!box) fail("The Harnesses page has no search box.", await browser.shot("no-search"));
  for (const type of ["mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 3 });
  await browser.send("Input.insertText", { text: name });
  let target;
  for (const until = Date.now() + 20_000; !target && Date.now() < until; await pause(300)) {
    target = await browser.evaluate(`(() => { const row = [...document.querySelectorAll("li.go")].find((each) => each.querySelector("h4")?.innerText.trim() === ${JSON.stringify(name)});
      const button = row && [...row.querySelectorAll("button.get")].find((each) => each.innerText.trim() === ${JSON.stringify(words)} && !each.disabled);
      if (!button) return null; button.scrollIntoView({ block: "center" }); const b = button.getBoundingClientRect();
      return { x: b.x + b.width / 2, y: b.y + b.height / 2, state: row.querySelector(".state")?.innerText.trim() ?? "",
        shelf: row.closest("section")?.querySelector(".shelf-top h4")?.firstChild?.textContent ?? "" }; })()`);
  }
  if (!target) fail(`The ${name} row has no ${words} button.`, await browser.shot(`no-${words.toLowerCase()}-${name.toLowerCase().replace(/\W+/g, "-")}`));
  return target;
};
const pressOnRow = async (browser, name, words) => {
  // A toast still on screen from the last press would read as this press's outcome.
  for (const until = Date.now() + 30_000; Date.now() < until && await browser.evaluate(`document.querySelectorAll("[data-sonner-toast]").length`); ) await pause(300);
  const target = await findOnRow(browser, name, words);
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: target.x, y: target.y, button: "left", clickCount: 1 });
  return target;
};

/** Waits for the install toast to settle, and returns what it said in the end. */
const outcome = async (ctx, browser, name, wanted) => {
  const ended = new RegExp(`${name} is installed\\.|Connect could not finish this\\.|${name} did not install\\.|Connect did not answer|[Rr]eturn to Home to finish setup`);
  const shown = await browser.see(ended, { name: `${name.toLowerCase()}-no-outcome`, timeoutMs: 420_000 });
  const said = ended.exec(shown)[0];
  const shot = await browser.shot(`${name.toLowerCase()}-outcome`);
  if (!shown.includes(wanted)) fail(`The install of ${name} ended with "${said}", not "${wanted}".`, shot);
  return shot;
};

const agentsFolder = (ctx) => join(ctx.data, "agents");
const leftovers = (ctx, agentId) => [
  ...existsSync(agentsFolder(ctx)) ? readdirSync(agentsFolder(ctx)).filter((entry) => entry.startsWith(".acquisition-")) : [],
  ...existsSync(join(agentsFolder(ctx), agentId)) ? readdirSync(join(agentsFolder(ctx), agentId)).map((entry) => `${agentId}/${entry}`) : [],
];

/** Presses Install on a harness Connect does not have, and proves it was installed, found and shown. */
const installs = (agentId, name) => async (ctx, state) => {
  const pin = pinned(agentId);
  const { shelf } = await pressOnRow(state.browser, name, "Install");
  if (shelf !== "More harnesses") fail(`${name} was on the ${shelf} shelf before it was installed.`, await state.browser.shot(`${agentId}-shelf`));
  const toast = await outcome(ctx, state.browser, name, `${name} is installed. Attach it to use it with Connect.`);
  const { row, path } = await agentRow(ctx, `${agentId}-status`, agentId);
  if (row?.installed !== true || row.binaryVersion !== pin.version) fail(`Connect did not find ${name} ${pin.version}.`, path);
  // Nothing else on this Mac has the harness, so the program Connect found is the one in its own folder.
  const home = join(agentsFolder(ctx), agentId, pin.version);
  const program = existsSync(home) && readdirSync(home, { recursive: true }).find((entry) => basename(entry) === agentId);
  if (!program) fail(`${name} ${pin.version} is not in Connect's own folder.`, ctx.save(`${agentId}-folder.txt`, leftovers(ctx, agentId).join("\n")));
  const typed = await ctx.check(`${agentId}-version`, `"${join(home, program)}" --version`, pin.version);
  const moved = await findOnRow(state.browser, name, "Attach");
  if (moved.shelf === "More harnesses" || moved.state !== "Not attached") fail(`${name} did not move to this Mac's shelf as installed.`, await state.browser.shot(`${agentId}-not-moved`));
  return [toast, path, typed.path, ctx.save(`${agentId}-shelf.txt`, `Before: More harnesses, Install\nAfter: ${moved.shelf}, ${moved.state}, Attach\n`), await state.browser.shot(`${agentId}-on-this-mac`)];
};

export const beforeStart = async (ctx, state) => {
  for (const name of ["opencode", "codex"]) if (existsSync(join(ctx.bin, name))) unlinkSync(join(ctx.bin, name));
  state.proxy = await startProxy(ctx);
};

export const steps = [
  {
    setup: "This Mac has no OpenCode and no Codex. Connect reaches the internet through a proxy that reads what npm sends.",
    run: async (ctx) => {
      for (const name of ["opencode", "codex"]) if ((await ctx.type(`command -v ${name}`)).code === 0) fail(`${name} is on the scratch PATH.`);
      for (let tries = 0; tries < 60; tries += 1) {
        const { row: opencode, path } = await agentRow(ctx, "status-before", "opencode");
        const { row: codex } = await agentRow(ctx, "status-before", "codex");
        if (opencode && codex && !opencode.detecting && !codex.detecting) {
          if (opencode.installed || codex.installed) fail("A harness is already installed in scratch Connect.", path);
          return path;
        }
        await pause(500);
      }
      fail("Connect did not list OpenCode and Codex.", join(ctx.dir, "daemon.log"));
    },
  },
  {
    user: "Types enclavis-connect link, opens the link, clicks Open Harnesses, searches OpenCode and presses Install, while npm's answer is changed on the way.",
    see: "\"Connect could not finish this. Try again.\" Nothing of OpenCode is in Connect's folder, and Connect still says it is not installed.",
    run: async (ctx, state) => {
      const pin = pinned("opencode");
      const link = await openWindow(ctx, state);
      // A Mac with no harness and no model opens on the setup guide, which leads to Harnesses.
      await state.browser.click((await state.browser.text()).includes("Open Harnesses") ? "Open Harnesses" : "Harnesses");
      const shown = await state.browser.see(/More harnesses/i, { name: "no-harnesses" });
      state.proxy.tamper = `/${pin.main.replace("/", "%2f")}/-/${pin.main.split("/").at(-1)}-${pin.version}.tgz`;
      await pressOnRow(state.browser, "OpenCode", "Install");
      const toast = await outcome(ctx, state.browser, "OpenCode", "Connect could not finish this. Try again.");
      state.proxy.tamper = undefined;
      if (!state.proxy.changed.length) fail("The proxy never changed an OpenCode package, so the refusal proves nothing.", ctx.save("proxy-served.txt", state.proxy.served.join("\n")));
      const left = leftovers(ctx, "opencode");
      if (left.length) fail("A refused OpenCode left files behind.", ctx.save("opencode-left.txt", left.join("\n")));
      const { row, path } = await agentRow(ctx, "opencode-status-refused", "opencode");
      if (row?.installed !== false) fail("Connect says OpenCode is installed after it refused the package.", path);
      return [link, ctx.save("harnesses-page.txt", shown), toast, path, ctx.save("proxy-changed.txt", `${state.proxy.changed.join("\n")}\n`)];
    },
  },
  {
    user: "Presses Install on OpenCode again, with npm's answer passed on as sent.",
    see: "\"OpenCode is installed. Attach it to use it with Connect.\" Connect finds the pinned version in its own folder, and OpenCode moves to this Mac's shelf with an Attach button.",
    run: installs("opencode", "OpenCode"),
  },
  {
    user: "Searches Codex and presses Install.",
    see: "\"Codex is installed. Attach it to use it with Connect.\" Connect finds the pinned version, and Codex moves to this Mac's shelf.",
    run: async (ctx, state) => {
      const shots = await installs("codex", "Codex")(ctx, state);
      state.browser.close();
      return [...shots, ctx.save("proxy-served.txt", `${state.proxy.served.join("\n")}\n`)];
    },
  },
];
