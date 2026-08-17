import { execFileSync } from "node:child_process";

const cli = process.argv[2];
if (!cli) throw new Error("usage: node scripts/start-preview-for-live.mjs <installed-cli>");
const env = { ...process.env };
const run = (args) => execFileSync(cli, args, { env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
run(["install"]);
const output = run(["open"]);
let receipt;
try { receipt = JSON.parse(output); } catch { throw new Error("installed public CLI did not return a BrowserOpenReceiptV1"); }
if (receipt.schema !== "BrowserOpenReceiptV1" || receipt.status !== "pass" || receipt.session_issued !== true || receipt.raw_capability_persisted !== false) throw new Error("installed public CLI did not return a redeemed BrowserOpenReceiptV1");
const status = JSON.parse(run(["status"]));
if (status.database?.owner !== "connectd") throw new Error("installed public CLI did not leave one connectd owner");
process.stdout.write(`${JSON.stringify({ schema: "InstalledPreviewStartV2", status: "pass", public_handoff: receipt, owner: status.database.owner })}\n`);
