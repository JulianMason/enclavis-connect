#!/usr/bin/env node
import { composeProductionHost } from "../../../packages/connect/src/internal/composition/compose.js";
import { runLifecycleCommand } from "./lifecycle.js";

const main = async () => {
  if (runLifecycleCommand(process.argv.slice(2))) return;
  const host = await composeProductionHost();
  console.log(`connectd ready transport=unix-domain socket=${host.control.socketPath}`);

  const stop = async (signal: string) => {
    await host.close();
    console.log(`connectd stopped signal=${signal}`);
    process.exit(0);
  };

  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
};

void main();
