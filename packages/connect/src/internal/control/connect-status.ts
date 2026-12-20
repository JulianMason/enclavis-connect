/*
 * connect.status, the Enclavis team cloud's check before each of its own Google calls: is Connect on, and which
 * Google tools it serves for the member now. While the list is not empty, the cloud leaves the call to Connect.
 * It reads only what the last offer left in memory: no network, no lease, no database.
 */
import type { CommandResponse } from "./connection-commands.js";

let google: readonly string[] = [];

/** The Google tool names the ready offered accounts have, set after each offer and cleared when the cloud goes. */
export const setGoogleServed = (names: readonly string[]): void => { google = [...new Set(names)]; };

/** The answer to connect.status, or undefined for any other action. */
export const connectStatus = (raw: string): CommandResponse | undefined => {
  let sent: { actionId?: unknown; operation?: unknown; input?: unknown } = {};
  try { sent = JSON.parse(raw) as typeof sent; } catch { return undefined; }
  if (sent.actionId !== "connect.status" || sent.operation !== "query") return undefined;
  if (typeof sent.input !== "object" || sent.input === null || Array.isArray(sent.input) || Object.keys(sent.input).length > 0) return { status: 400, body: JSON.stringify({ error: "invalid_input", message: "Send connect.status with an empty input." }) };
  return { status: 200, body: JSON.stringify({ schema: "ConnectStatusV1", at: new Date().toISOString(), tools: { google } }) };
};
