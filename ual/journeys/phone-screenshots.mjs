import { createHash, randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { steps as images } from "./phone-images.mjs";
import { delegatedModel, delegationProvider } from "../lib/delegation.mjs";
import { both, pause, signs, stopShown, tap } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";
export { beforeStart } from "./phone-files.mjs";

export const title = "Choose real phone screenshots and verify captioned and image-only OpenCode turns";
export const needs = ["opencode"];
const route = `${delegationProvider}/${delegatedModel}`;
const editor = '[data-component=composer-editor][contenteditable=true]';
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const question = "Read the six digits after Pier in each screenshot's draft. Reply only with the numbers in image order separated by a space. Do the same for my next screenshot with no caption. No tools.";

async function choose(browser, paths) {
  let picker;
  browser.on('Page.fileChooserOpened', event => { picker = event; });
  await browser.send('Page.setInterceptFileChooserDialog', { enabled: true });
  try {
    await tap(browser, editor);
    await tap(browser, '[data-action=composer-attach-file]');
    for (let i = 0; i < 50 && !picker; i++) await pause(100);
    if (picker?.mode !== 'selectMultiple' || !picker.backendNodeId) fail('The mobile picker did not open.', await browser.shot('picker-missing'));
    await browser.send('DOM.setFileInputFiles', { backendNodeId: picker.backendNodeId, files: paths });
  } finally { await browser.send('Page.setInterceptFileChooserDialog', { enabled: false }); }
}

const previews = browser => browser.evaluate(`[...document.querySelectorAll('[data-slot=composer-attachment] img')].filter(n => n.naturalWidth && n.naturalHeight && n.getBoundingClientRect().width && n.getBoundingClientRect().height).length`);
const waitPreviews = async (browser, count) => {
  for (let i = 0; i < 100 && await previews(browser) !== count; i++) await pause(100);
  if (await previews(browser) !== count) fail('Missing screenshot previews.', await browser.shot('missing-previews'));
};

export const steps = [
  // Only the real vision seed, pairing and thread opener; stop before the paste scenario.
  ...images.slice(0, -2),
  {
    user: "Capture five different unsent drafts. Choose all five, remove the last two accepted images, then try a text file.",
    see: "The fifth screenshot and unsupported file are refused. The caption and first two previews remain.",
    run: async (ctx, state) => {
      const { browser } = state;
      const ready = () => browser.evaluate(`document.querySelector('[data-action=composer-model][data-control-type=drawer] bdi:last-of-type')?.textContent === ${JSON.stringify(delegatedModel)}`);
      for (let i = 0; i < 100 && !await ready(); i++) await pause(300);
      if (!await ready()) fail("Vision model did not load.", await browser.shot("model"));
      const drafts = [1, 2, 3, 4, 5].map(i => randomInt(i * 100000, (i + 1) * 100000));
      state.expected = drafts.slice(0, 2).join(" ");
      state.solo = String(drafts[2]);
      const paths = [];
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
      for (const [index, value] of ["light", "dark", "light", "dark", "light"].entries()) {
        await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value }] });
        await tap(browser, editor);
        const text = `Pier ${drafts[index]}`;
        await browser.send("Input.insertText", { text });
        await pause(500);
        if (!await browser.evaluate(`!location.hash.startsWith('#p=') && document.documentElement.dataset.colorScheme === '${value}' && !document.querySelector('[data-component=connect-server]') && document.querySelector('${editor}').innerText.trim() === ${JSON.stringify(text)}`)) fail("Expected just the scratch draft in the requested theme.");
        paths.push(await browser.shot(`draft-${value}`));
        await browser.evaluate(`getSelection().selectAllChildren(document.querySelector('${editor}'))`);
        for (const type of ["keyDown", "keyUp"]) await browser.send("Input.dispatchKeyEvent", { type, key: "Backspace", code: "Backspace", windowsVirtualKeyCode: 8 });
        if (!await browser.evaluate(`document.querySelector('${editor}').innerText.trim() === ''`)) fail("Draft did not clear.");
      }
      state.soloFile = paths[2];
      const captures = paths.map(path => {
        const bytes = readFileSync(path);
        return { sha256: digest(bytes), bytes: bytes.length, width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
      });
      state.files = captures.slice(0, 2);
      state.soloHash = captures[2].sha256;
      const total = captures.slice(0, 4).reduce((sum, file) => sum + file.bytes, 0);
      const inventory = ctx.save("selected.json", JSON.stringify(captures));
      if (total > 3 * 1024 * 1024 || captures.some(f => f.width !== 1170 || f.height !== 2532 || f.bytes > 3 * 1024 * 1024) || new Set(captures.map(f => f.sha256)).size !== 5) fail("Need five distinct full-size phone PNGs, first four within budget.", inventory);
      await browser.send("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: "light" }] });
      await tap(browser, editor);
      await browser.send("Input.insertText", { text: question });
      await choose(browser, paths);
      await browser.see('Choose up to four images', { timeoutMs: 10_000, name: 'missing-limit' });
      await waitPreviews(browser, 4);
      const limited = await browser.shot('fifth-refused');
      for (const count of [3, 2]) {
        await tap(browser, '[data-slot=composer-attachment]:last-of-type button');
        await waitPreviews(browser, count);
      }
      // Files may ignore accept. Use the existing scratch project README, not a fabricated image.
      await choose(browser, [join(ctx.work, 'README.txt')]);
      await browser.see('Choose a PNG, JPEG or WebP screenshot', { timeoutMs: 10_000, name: 'missing-type-error' });
      if (await previews(browser) !== 2 || !await browser.evaluate(`document.querySelector('${editor}').innerText.trim() === ${JSON.stringify(question)} && document.querySelectorAll('[data-slot=composer-attachment]').length === 2`)) fail('Rejected file changed the valid draft.', await browser.shot('draft-lost'));
      const rejected = await browser.shot('unsupported-refused');
      await tap(browser, editor);
      return [inventory, ...paths, limited, rejected, ...await both(browser, "selected")];
    },
  },
  {
    user: "Tap Send once and check the reply and the native OpenCode record.",
    see: "Both drafts are read in order. Exactly one new user turn contains both original PNGs.",
    run: async (ctx, state) => {
      const { browser, session, files, expected } = state;
      await browser.click("Send");
      const delivered = () => browser.evaluate(`(() => {
        const editor = document.querySelector('${editor}');
        const replies = [...document.querySelectorAll('[data-component=text-part] [data-slot=text-part-body]')];
        return replies.at(-1)?.innerText.trim() === ${JSON.stringify(expected)} && !document.querySelector('[data-slot=composer-attachment]') &&
          editor && !editor.querySelector('[data-mention]') && !/[^\\s\\u200b]/.test(editor.textContent);
      })()`);
      for (const until = Date.now() + 240_000; Date.now() < until; await pause(400)) if (await delivered() && !await stopShown(browser)) break;
      const file = join(ctx.dir, "screenshots.json");
      const result = await ctx.type('opencode session export --standalone "$SESSION" > "$EXPORT_FILE"', { env: { SESSION: session, EXPORT_FILE: file } });
      if (result.code) fail("Scratch export failed.", await browser.shot('export-failed'));
      const { info, messages } = JSON.parse(readFileSync(file, "utf8"));
      const turns = messages.filter(row => ["user", "assistant"].includes(row.type));
      const [, , user, reply] = turns;
      const hashes = (user?.files ?? []).map(f => f.mime === "image/png" && typeof f.data === "string" ? digest(Buffer.from(f.data, "base64")) : null);
      const onRoute = model => `${model?.providerID}/${model?.id}` === route;
      const proof = ctx.save("delivered.json", JSON.stringify({ hashes, turns: turns.length, ordered: hashes.join() === files.map(f => f.sha256).join(), route: onRoute(reply?.model) ? route : null }));
      if (info.id !== session || turns.map(t => t.type).join() !== "user,assistant,user,assistant" || user.text !== question ||
          hashes.length !== 2 || hashes.some((hash, i) => hash !== files[i].sha256) || (info.model && !onRoute(info.model)) ||
          messages.some(row => (row.model || row.type === "assistant" || row.type === "model-switched") && !onRoute(row.model)) ||
          !reply.time?.completed || reply.error || reply.content.filter(p => p.type === "text").map(p => p.text).join("").trim() !== expected ||
          !await delivered() || await stopShown(browser)) fail("Screenshot turn, hashes or vision answer did not match.", proof, await browser.shot("delivery-failed"));
      const thumbs = () => browser.evaluate(`(() => {
        const images = [...document.querySelectorAll('[data-slot=user-message-attachment-image]')];
        return images.map(img => {
          const r = img.getBoundingClientRect();
          return { width: img.naturalWidth, height: img.naturalHeight, shown: r.width > 0 && r.height > 0 &&
            r.left >= 0 && r.right <= innerWidth && r.top >= 0 && r.bottom <= innerHeight &&
            img.closest('[data-slot=user-message-attachment]')?.contains(document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2)) };
        });
      })()`);
      const intact = list => list?.length === 2 && list.every(img => img.shown && img.width === 1170 && img.height === 2532);
      for (let i = 0; i < 50 && !intact(await thumbs()); i++) await pause(100);
      const initial = await thumbs();
      if (!intact(initial)) fail('Transcript dropped a screenshot after admission.', ctx.save('missing.json', JSON.stringify(initial ?? null)), await browser.shot('missing-initial'));
      const shots = await both(browser, "delivered");
      // A fresh document has no optimistic blob URLs. Verify the actual transcript thumbnails.
      const before = await signs(browser, state);
      await browser.go(await browser.evaluate('location.origin + "/"'));
      await browser.click("Use passkey");
      await tap(browser, `[data-slot=enclavis-harness-logo][data-session="ses.opencode.${session}"]`, { timeoutMs: 60_000 });
      for (let i = 0; i < 100 && !(intact(await thumbs()) && await delivered()); i++) await pause(300);
      const list = await thumbs();
      const reopened = ctx.save('reopened.json', JSON.stringify({ initial, thumbnails: list, over128KiB: files.reduce((sum, f) => sum + f.bytes, 0) > 128 * 1024 }));
      if (!intact(list) || !await delivered() || await signs(browser, state) <= before) fail('Screenshots did not survive unlock.', reopened, await browser.shot('missing-thumbnails'));
      return [proof, reopened, ...shots, ...await both(browser, "reopened")];
    },
  },
  {
    user: 'Choose a third screenshot and send it without a caption.',
    see: 'One new image-only prompt with its original bytes and one completed answer reading the new digits.',
    run: async (ctx, { browser, session, solo, soloFile, soloHash }) => {
      await choose(browser, [soloFile]);
      await waitPreviews(browser, 1);
      await tap(browser, editor);
      if (!await browser.evaluate(`document.querySelector('${editor}').innerText.trim() === ''`)) fail('Expected no caption.');
      const draft = await browser.shot('image-only');
      await browser.click('Send');
      const shown = () => browser.evaluate(`(() => {
        const last = [...document.querySelectorAll('[data-component=user-message]')].at(-1);
        const image = last?.querySelector('[data-slot=user-message-attachment-image]');
        return image?.naturalWidth === 1170 && image.naturalHeight === 2532 && !document.querySelector('[data-slot=composer-attachment]') &&
          [...document.querySelectorAll('[data-component=text-part] [data-slot=text-part-body]')].at(-1)?.innerText.trim() === '${solo}';
      })()`);
      for (const end = Date.now() + 240_000; Date.now() < end; await pause(400)) if (await shown() && !await stopShown(browser)) break;
      const file = join(ctx.dir, 'image-only.json');
      const result = await ctx.type('opencode session export --standalone "$SESSION" > "$FILE"', { env: { SESSION: session, FILE: file } });
      if (result.code) fail('Could not export image-only history.', draft, await browser.shot('solo-export-failed'));
      const { info, messages } = JSON.parse(readFileSync(file, 'utf8'));
      const turns = messages.filter(m => m.type === 'assistant' || m.type === 'user');
      const user = turns.at(-2), reply = turns.at(-1), png = user?.files?.[0];
      const hash = png?.mime === 'image/png' && typeof png.data === 'string' && digest(Buffer.from(png.data, 'base64'));
      const proof = ctx.save('solo.json', JSON.stringify({ hash, turns: turns.length, empty: user?.text === '', completed: !!reply?.time?.completed }));
      if (info.id !== session || turns.map(t => t.type).join() !== 'user,assistant,user,assistant,user,assistant' || user.text !== '' || user.files?.length !== 1 || hash !== soloHash ||
          reply.error || !reply.time?.completed || `${reply.model?.providerID}/${reply.model?.id}` !== route || reply.content.filter(p => p.type === 'text').map(p => p.text).join('').trim() !== solo ||
          !await shown() || await stopShown(browser)) fail('Image-only send failed.', draft, proof, await browser.shot('solo-failed'));
      return [draft, proof, ...await both(browser, 'solo-delivered')];
    },
  },
];
