import { needs, steps as remote } from "./phone-remote.mjs";
import { pause, phoneSteps, write } from "../lib/phone.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Phone layout: agent picker, formatted replies and an unobstructed conversation";
export { needs };

const paired = phoneSteps.length + 2;
export const steps = [
  ...remote.slice(0, paired),
  {
    user: "Selects OpenCode on All projects at a narrow phone width.",
    see: "The picker fits on screen and the OpenCode session remains visible.",
    run: async (ctx, { browser }) => {
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 568, deviceScaleFactor: 2, mobile: true });
      const fits = await browser.evaluate(`(() => {
        const picker = document.querySelector('select[data-slot=enclavis-harness-filter]');
        if (!picker) return false;
        picker.value = 'opencode';
        picker.dispatchEvent(new Event('change', { bubbles: true }));
        const box = picker.getBoundingClientRect();
        return picker.selectedOptions[0]?.text === 'OpenCode' && box.left >= 0 && box.right <= innerWidth &&
          box.height >= 44 && box.width >= 160 && !!document.querySelector('[data-harness=opencode]');
      })()`);
      if (!fits) fail("The agent picker is missing or cramped.", await browser.shot("picker-failure"));
      return [await browser.shot("narrow-picker")];
    },
  },
  remote[paired],
  {
    user: "Asks OpenCode to read a project file with Markdown formatting.",
    see: "The reply shows bold text and inline code above the composer, even at reduced height.",
    run: async (ctx, { browser }) => {
      await ctx.check("formatted-readme", "printf '%s\\n' '**Harbour** opens at `dusk`.' > README.txt");
      await write(browser, "Use the read tool to read `README.txt` and repeat its Markdown exactly.");
      for (let attempt = 0; attempt < 120; attempt++) {
        if (await browser.evaluate(`[...document.querySelectorAll('[data-component=text-part] strong')].some(node => node.textContent === 'Harbour' && node.closest('[data-component=text-part]').querySelector('code')?.textContent === 'dusk')`)) break;
        await pause(500);
      }
      await browser.send("Emulation.setDeviceMetricsOverride", { width: 320, height: 440, deviceScaleFactor: 2, mobile: true });
      await pause(500);
      const visible = await browser.evaluate(`(() => {
        const viewport = document.querySelector('[data-slot=enclavis-session-viewport]')?.getBoundingClientRect();
        const dock = document.querySelector('[data-component=session-composer-dock]')?.getBoundingClientRect();
        const bold = [...document.querySelectorAll('[data-component=text-part] strong')].find(node => node.textContent === 'Harbour');
        const code = bold?.closest('[data-component=text-part]').querySelector('code');
        return viewport && dock && code?.textContent === 'dusk' && viewport.bottom <= dock.top + 1 && dock.bottom <= innerHeight + 1 &&
          bold.getBoundingClientRect().top >= viewport.top && code.getBoundingClientRect().bottom <= viewport.bottom + 1;
      })()`);
      if (!visible) fail("The reply lost formatting or the composer obscured it.", await browser.shot("chat-failure"));
      return [await browser.shot("short-chat")];
    },
  },
];
