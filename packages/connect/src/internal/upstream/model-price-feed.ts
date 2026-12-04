import { createHash } from "node:crypto";
import { isSea } from "node:sea";
import type { DatabaseSync } from "node:sqlite";
import type { BackgroundClock } from "../background-clock.js";
import { priceEarlierAttempts, readPriceFeed, storeModelPrices, storedPriceRevision } from "../persistence/model-prices.js";
import { sendOutbound } from "./http-request.js";

const feedUrl = "https://models.dev/api.json";

/**
 * Fetches public model prices from models.dev when the daemon starts and every six hours after.
 * The request carries nothing but the revision Connect holds, so an unchanged document is not
 * sent again. A failed fetch keeps the last good prices; stop ends a fetch in flight.
 * A daemon run from source with ENCLAVIS_CONNECT_SCRATCH_PRICE_FEED=off never fetches and prices
 * from the copy built in, so tests and scratch runs stay off the network. The release build is a
 * single executable, where isSea() is true, so the setting does nothing there.
 * Once at start, and after each fetch that stores new prices, calls that settled before their
 * price was known are priced.
 */
export const startModelPriceFeed = (clock: BackgroundClock, db: DatabaseSync): void => {
  const off = !isSea() && process.env.ENCLAVIS_CONNECT_SCRATCH_PRICE_FEED === "off";
  const ending = new AbortController();
  let fetching: Promise<void> | undefined, pricedOnce = false;
  const fetchOnce = async (): Promise<string | undefined> => {
    const held = storedPriceRevision(db);
    const etag = held !== undefined && /^(W\/)?"/.test(held) ? held : undefined;
    let outcome: string, models = 0;
    try {
      const response = await sendOutbound({ url: feedUrl, method: "GET", headers: { accept: "application/json", ...(etag === undefined ? {} : { "if-none-match": etag }) }, timeoutMs: 60_000, overallTimeoutMs: 120_000, maximumBytes: 16 << 20, stop: ending.signal, quiet: true });
      if (response.status === 200) {
        let feed: unknown;
        try { feed = JSON.parse(response.body); } catch { feed = undefined; }
        const rows = readPriceFeed(feed);
        models = rows.length;
        const revision = response.headers.etag !== undefined && response.headers.etag.length <= 256 ? response.headers.etag : `sha256:${createHash("sha256").update(response.body).digest("hex")}`;
        if (rows.length > 0 && !ending.signal.aborted) storeModelPrices(db, rows, revision, new Date().toISOString());
        outcome = rows.length > 0 ? "stored" : "unreadable";
      } else outcome = response.status === 304 ? "not_modified" : `status_${response.status}`;
    } catch {
      if (ending.signal.aborted) return undefined;
      outcome = "unreachable";
    }
    console.error(JSON.stringify({ event: "model_price_feed", outcome, models, revision: storedPriceRevision(db) ?? "built_in" }));
    return outcome;
  };
  const refresh = async (): Promise<void> => {
    const outcome = off ? "off" : await fetchOnce();
    if (outcome === undefined || (pricedOnce && outcome !== "stored")) return;
    pricedOnce = true;
    const { priced, unknown } = await priceEarlierAttempts(db, ending.signal);
    console.error(JSON.stringify({ event: "model_price_backfill", priced, unknown }));
  };
  clock.every({ name: "model_price_feed_failed", everyMs: 6 * 60 * 60_000, now: true, run: () => (fetching = refresh()), stop: () => { ending.abort(); return fetching; } });
};
