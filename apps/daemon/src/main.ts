#!/usr/bin/env node
import { startConnectDaemon } from "@enclavis/connect/daemon";

const main = async () => {
  const daemon = await startConnectDaemon();
  console.log(`connectd ready transport=unix-domain socket=${daemon.host.control.socketPath}`);

  const stop = async (signal: string) => {
    await daemon.close();
    console.log(`connectd stopped signal=${signal}`);
    process.exit(0);
  };

  process.once("SIGINT", () => void stop("SIGINT"));
  process.once("SIGTERM", () => void stop("SIGTERM"));
};

void main();
