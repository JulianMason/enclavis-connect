// Brain sync: the owner picks the models Brain writes and shortens notes with, in the window and
// in the terminal, and Connect refuses a model it cannot serve.
import { openWindow } from "../lib/browser.mjs";
import { startFixtures } from "../lib/fixtures.mjs";
import { fail } from "../lib/scratch.mjs";
import { connectModelAndNotes } from "../lib/setup.mjs";

export const title = "Brain sync";
export const needs = [];

// The trigger shows its value, so find it by its label, then press it with a real mouse.
const press = async (browser, label) => {
  const box = await browser.evaluate(`(() => { const node = document.querySelector('[aria-label="${label}"]'); if (!node) return null; node.scrollIntoView({ block: "center" }); const box = node.getBoundingClientRect(); return { x: box.x + box.width / 2, y: box.y + box.height / 2 }; })()`);
  if (!box) fail(`No control is labelled ${label}.`, await browser.shot("no-control"));
  for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await browser.send("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
};

const brain = async (ctx, name) => {
  const read = await ctx.check(name, "enclavis-connect control memory.read query", "MemoryReadV1");
  return { view: JSON.parse(read.out), path: read.path };
};

export const steps = [
  {
    setup: "Connect a loopback model, so Connect can serve a model named echo.",
    run: async (ctx, state) => {
      state.fixtures = await startFixtures();
      ctx.onStop(() => state.fixtures.stop());
      return connectModelAndNotes(ctx, state.fixtures);
    },
  },
  {
    user: "Opens Brain settings in the Connect window and picks echo as the model that writes notes.",
    see: "Brain settings lists the models. After the pick, Brain says it uses echo, and Brain's learning status shows echo as chosen.",
    run: async (ctx, state) => {
      const link = await openWindow(ctx, state);
      const { browser } = state;
      await browser.click("Brain");
      await browser.click("Brain settings");
      await browser.see("Writes notes", { name: "no-models" });
      await press(browser, "Model that writes notes");
      await browser.click("echo");
      await browser.see("Brain uses echo.", { name: "no-pick-toast" });
      const shot = await browser.shot("model-picked");
      const { view, path } = await brain(ctx, "picked");
      if (!view.learning.models.includes("echo")) fail("Brain did not list echo as a model Connect can serve.", path);
      if (view.learning.chosen.observer !== "echo" || view.learning.observer !== "echo") fail("Brain's learning status does not show echo as the chosen note writer.", path);
      if (view.learning.chosen.reflector !== null) fail("The model that shortens notes changed with no pick.", path);
      return [link, shot, path];
    },
  },
  {
    user: "Types a model for both roles with enclavis-connect control memory.change, then a model Connect cannot serve.",
    see: "Brain's learning status shows echo for both. The unknown model is refused with a plain message, and the choice stays as it was.",
    run: async (ctx) => {
      const set = await ctx.check("pick-both", `enclavis-connect control memory.change commit '{"op":"model","observer":"echo","reflector":"echo"}' --confirm`, "MemoryChangedV1");
      const { view, path } = await brain(ctx, "both");
      if (view.learning.chosen.reflector !== "echo" || view.learning.reflector !== "echo") fail("Brain's learning status does not show echo as the chosen shortener.", path);
      const refused = await ctx.check("unknown-model", `enclavis-connect control memory.change commit '{"op":"model","observer":"no-such-model","reflector":null}' --confirm`, "Connect cannot serve the model no-such-model. Pick one of the models Brain lists.", { code: "any" });
      if (refused.code === 0) fail("Connect took a model it cannot serve.", refused.path);
      const after = await brain(ctx, "after-refusal");
      if (after.view.learning.chosen.observer !== "echo") fail("A refused model changed the choice.", after.path);
      const reset = await ctx.check("back-to-default", `enclavis-connect control memory.change commit '{"op":"model","observer":null,"reflector":null}' --confirm`, "MemoryChangedV1");
      const cleared = await brain(ctx, "default");
      if (cleared.view.learning.chosen.observer !== null || cleared.view.learning.chosen.reflector !== null) fail("Default did not clear the choice.", cleared.path);
      return [set.path, path, refused.path, after.path, reset.path, cleared.path];
    },
  },
];
