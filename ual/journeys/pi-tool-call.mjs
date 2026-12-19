// Pi at its newest major version, attached to Connect, uses a connected tool when asked in plain words,
// then reads a Skill the person adds through Connect.
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { harnessToolSteps, npmInstall } from "../lib/harness-tool-journey.mjs";
import { fail } from "../lib/scratch.mjs";

export const title = "Pi uses a Connect tool and a Connect Skill";
export const needs = [];

const version = process.env.UAL_PI_VERSION ?? "1.10.0";
const skill = "release-notes";
const said = (calls) => JSON.stringify(calls);

export const steps = [
  ...harnessToolSteps({
    name: "Pi", agentId: "pi", version, how: "with npm, under their own Node in their home",
    install: (ctx) => npmInstall(ctx, "pi", `@earendil-works/pi-coding-agent@${version}`, version),
    ask: (words) => `enclavis-connect run pi -p "${words}"`,
    waitsLong: true,
  }),
  {
    user: "Reads what Connect told Pi when it called a tool its code mode keeps inside one program.",
    see: "Connect named Pi's own program tool, enclavis_conductor_run, and Pi used it.",
    run: (ctx, state) => {
      const path = ctx.save("model-calls.json", JSON.stringify(state.fixtures.model.calls, null, 2));
      if (!said(state.fixtures.model.calls).includes("inside one enclavis_conductor_run program")) fail("Connect did not name enclavis_conductor_run when it refused a direct call.", path);
      return path;
    },
  },
  {
    user: `Writes a Skill folder, ${skill}, and adds it in Connect: control packages.install prepare, then commit with --confirm.`,
    see: "Connect adds the Package and writes the Skill into Pi's own Skills folder.",
    run: async (ctx, state) => {
      const root = join(ctx.work, skill);
      mkdirSync(root, { recursive: true });
      writeFileSync(join(root, "SKILL.md"), `---\nname: ${skill}\ndescription: Write release notes in the team's house style.\n---\n\n# Release notes\n\nList each change in one plain sentence.\n`);
      state.before = state.fixtures.model.calls.length;
      if (said(state.fixtures.model.calls).includes(skill)) fail(`Pi saw ${skill} before it was added.`, ctx.save("model-calls-before-skill.json", JSON.stringify(state.fixtures.model.calls, null, 2)));
      const change = await ctx.change("add-skill", "packages.install", { kind: "install", source: { kind: "local_directory", rootPath: root, locator: root }, label: skill, license: "MIT", desiredState: "enabled" });
      if (change.result.status !== "applied") fail(`Adding the Skill was not applied: ${change.result.reason ?? change.result.status}.`, change.paths);
      const written = join(ctx.home, ".pi/agent/skills", skill, "SKILL.md");
      if (!existsSync(written)) fail(`Connect did not write ${written}.`, change.paths);
      return change.paths;
    },
  },
  {
    user: "Types: enclavis-connect run pi -p \"Reply with the single word ok.\"",
    see: `Pi starts with ${skill} among its Skills.`,
    run: async (ctx, state) => {
      const done = await ctx.type("enclavis-connect run pi -p \"Reply with the single word ok.\"", { timeoutMs: 300_000 });
      const path = ctx.save("pi-with-skill.txt", `exit ${done.code}\n--- stdout\n${done.out}\n--- stderr\n${done.err}`);
      const calls = ctx.save("model-calls-with-skill.json", JSON.stringify(state.fixtures.model.calls.slice(state.before), null, 2));
      if (done.code !== 0) fail(`Pi ended with exit ${done.code}.`, path);
      if (!said(state.fixtures.model.calls.slice(state.before)).includes(`<name>${skill}</name>`)) fail(`Pi did not tell its model about ${skill}.`, calls, path);
      return [path, calls];
    },
  },
];
