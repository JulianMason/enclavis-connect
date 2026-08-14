import { execFileSync } from "node:child_process";

const cli = process.argv[2];
if (!cli) throw new Error("usage: node scripts/start-preview-for-live.mjs <installed-cli>");
const env = { ...process.env, ENCLAVIS_CONNECT_NO_BROWSER: "1" };
const run = (args) => execFileSync(cli, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
run(["install"]);
const output = run(["open"]);
const url = output.match(/https?:\/\/127\.0\.0\.1:\d+\/#ticket=[A-Za-z0-9_-]+/)?.[0];
if (!url) throw new Error(`installed public CLI did not return a loopback capability URL: ${output.trim()}`);
const status = JSON.parse(run(["status"]));
if (status.database?.owner !== "connectd") throw new Error("installed public CLI did not leave one connectd owner");
process.stdout.write(`${JSON.stringify({ schema: "InstalledPreviewStartV1", status: "pass", url, owner: status.database.owner })}\n`);
