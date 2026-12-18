// Builds the phone app: the vendored OpenCode web app (vendor/opencode), our numbered patches in
// apps/phone/patches applied in order, our own files from apps/phone/src as src/enclavis, then Vite.
// Any patch that does not apply stops the build. Output: apps/phone/dist, with the notices beside it.
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";

const here = resolve(new URL(".", import.meta.url).pathname);
const vendor = resolve(here, "../../vendor/opencode");
const tree = join(here, ".cache/build");
const dist = join(here, "dist");
const run = (command, args, cwd, env = {}) => execFileSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, ...env } });

// A fresh copy of the upstream sources; the installed node_modules stay for speed.
mkdirSync(tree, { recursive: true });
for (const entry of readdirSync(tree)) if (entry !== "node_modules") rmSync(join(tree, entry), { recursive: true, force: true });
cpSync(vendor, tree, { recursive: true });

cpSync(join(here, "src"), join(tree, "packages/app/src/enclavis"), { recursive: true });
// The harness logos each session row shows: the same files Connect's window uses.
for (const logo of ["opencode", "openai", "claude", "pi"]) cpSync(resolve(here, `../web/public/vendor/logos/${logo}.svg`), join(tree, `packages/app/public/harness/${logo}.svg`));

const patches = readdirSync(join(here, "patches")).filter((name) => /^\d{4}-[\w-]+\.patch$/.test(name)).sort();
for (const name of patches) {
  try { execFileSync("git", ["apply", "--whitespace=nowarn", join(here, "patches", name)], { cwd: tree, stdio: "pipe", env: { ...process.env, GIT_CEILING_DIRECTORIES: join(here, ".cache") } }); }
  catch (error) { console.error(`patch ${name} does not apply to OpenCode ${JSON.parse(readFileSync(join(vendor, "UPSTREAM.json"), "utf8")).tag}:\n${error.stderr}`); process.exit(1); }
  console.log(`applied ${name}`);
}

run("bun", ["install", "--frozen-lockfile", "--ignore-scripts"], tree);
// The sealed link package as pnpm built it, where the app's imports find it.
const sealedLink = resolve(here, "../../packages/sealed-link-web");
for (const entry of ["package.json", "dist"]) cpSync(join(sealedLink, entry), join(tree, "packages/app/node_modules/@enclavis/sealed-link-web", entry), { recursive: true });
const pierre = join(tree, "packages/ui/node_modules/@pierre/diffs");
const license = readFileSync(join(pierre, "LICENSE.md"), "utf8");
if (!license.trim()) throw new Error("Empty @pierre/diffs license");
if (process.argv.includes("--prepare-only")) process.exit(0);
run("bun", ["run", "build"], join(tree, "packages/app"), { ENCLAVIS_PHONE_ICONS: join(here, "public/icons") });

rmSync(dist, { recursive: true, force: true });
cpSync(join(tree, "packages/app/dist"), dist, { recursive: true, filter: (source) => !source.endsWith(".map") });

// The licence texts of OpenCode and of what its build bundles, shipped beside the app.
const notices = [
  ["Enclavis Connect phone app", readFileSync(resolve(here, "../../LICENSE"), "utf8")],
  [`OpenCode ${JSON.parse(readFileSync(join(vendor, "UPSTREAM.json"), "utf8")).tag} web app (MIT), with our changes in apps/phone/patches`, readFileSync(join(vendor, "LICENSE"), "utf8")],
  ["@pierre/diffs (Apache License 2.0)", [license, ...["NOTICE", "NOTICE.md"].filter((file) => existsSync(join(pierre, file))).map((file) => readFileSync(join(pierre, file), "utf8"))].join("\n\n")],
  ["Fonts and Nerd Fonts glyphs (SIL Open Font License 1.1, MIT and others)", ["nerd-fonts-notice.txt", "nerd-fonts-licenses.txt"].map((file) => readFileSync(join(vendor, "packages/app/src/settings/about/notices", file), "utf8")).join("\n\n")],
];
writeFileSync(join(dist, "THIRD_PARTY_NOTICES.txt"), notices.map(([name, text]) => `${name}\n${"=".repeat(name.length)}\n\n${text.trim()}\n`).join("\n\n"));
console.log(`phone app built from ${patches.length} patches into ${dist}`);
