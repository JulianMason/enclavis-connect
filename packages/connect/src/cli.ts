#!/usr/bin/env node
import { runOwnerCommand } from "./internal/cli/owner-command.js";

await runOwnerCommand(process.argv.slice(2));
