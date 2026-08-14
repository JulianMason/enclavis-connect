#!/usr/bin/env node
import { composeProductionHost } from "../../../packages/connect/src/internal/composition/compose.js";
import { runLifecycleCommand } from "./lifecycle.js";

const main = async () => {
  if (await runLifecycleCommand(process.argv.slice(2))) return;
  const host = await composeProductionHost();
  console.log(`connectd ready transport=unix-domain socket=${host.control.socketPath}`);

  let stopping: Promise<void> | undefined;
  const stop = (signal: string): Promise<void> => stopping ??= host.close().then(() => {
    console.log(`connectd stopped signal=${signal}`);
    process.exit(0);
  });

  process.on("SIGINT", () => void stop("SIGINT"));
  process.on("SIGTERM", () => void stop("SIGTERM"));
};

void main();
