#!/usr/bin/env node
import { createConnectClient } from "./client.js";

const command = process.argv[2] ?? "status";
if (command !== "status") {
  console.error("Usage: connect status");
  process.exitCode = 2;
} else {
  try {
    const status = await createConnectClient().status();
    process.stdout.write(`${JSON.stringify(status, null, 2)}\n`);
  } catch (error) {
    console.error(error instanceof Error ? error.message : "connectd status failed");
    process.exitCode = 1;
  }
}
