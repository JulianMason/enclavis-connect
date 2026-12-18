import { runOwnedCommand } from "../../../scripts/bounded-io.mjs";

type BrowserReceiptReader = (ticketSha256: string, socket: string, timeoutMs: number) => Promise<{ readonly state: string; readonly session_issued: boolean; readonly redeemed_at?: string }>;

/** Hands the one-use capability URL to the macOS browser, then waits for connectd to see it redeemed. */
export const invokeMacosBrowserOpen = async (url: string, opener = "/usr/bin/open"): Promise<void> => {
  try { await runOwnedCommand(opener, [url], { timeoutMs: 15_000, label: "daemon lifecycle open browser", stdio: "ignore" }); }
  catch { throw new Error("Connect browser open failed: /usr/bin/open did not hand off the capability URL"); }
};

export const waitForBrowserTicketRedemption = async (
  ticketSha256: string,
  socket: string,
  requestReceipt: BrowserReceiptReader,
  timeoutMs = 15_000,
): Promise<{ redeemed_at: string }> => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const receipt = await requestReceipt(ticketSha256, socket, Math.max(100, Math.min(2_000, deadline - Date.now())));
      if (receipt.state === "redeemed" && receipt.session_issued === true && receipt.redeemed_at) return { redeemed_at: receipt.redeemed_at };
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  throw new Error("Connect browser open failed: capability ticket was not redeemed within 15000ms");
};
