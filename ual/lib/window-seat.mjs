// The Connect window as a journey plays it on a headless scratch Connect: a stand in that passes
// Connect's peer check (ENCLAVIS_CONNECT_WINDOW_PATH) holds the window seat on the socket and answers
// asks with the seat's key, as the Connect window does.
import { request } from "node:http";
import { join } from "node:path";
import { fail } from "./scratch.mjs";

const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/** Asks Connect for the window seat over its socket. A seat granted stays held while the answer stays open. */
export const takeSeat = (ctx) => new Promise((resolve, reject) => {
  const req = request({ agent: false, socketPath: join(ctx.data, "connectd.sock"), path: "/v1/control/window-seat", method: "POST" }, (res) => {
    if (res.statusCode === 200) { resolve({ status: 200, key: res.headers["x-connect-window"], release: () => req.destroy() }); return; }
    let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, text }));
  });
  req.on("error", reject); req.end();
});

/** One control action the way the Connect window sends it: with the seat's key. */
export const asWindow = (ctx, seat, actionId, operation, input) => new Promise((resolve, reject) => {
  const body = JSON.stringify({ schema: "connect.control.v1", actionId, operation, input });
  const req = request({ agent: false, socketPath: join(ctx.data, "connectd.sock"), path: "/v1/control/action", method: "POST", headers: { "content-type": "application/json", "content-length": Buffer.byteLength(body), "x-connect-surface": "desktop-window", "x-connect-window": seat.key } }, (res) => {
    let text = ""; res.setEncoding("utf8"); res.on("data", (chunk) => { text += chunk; }); res.on("end", () => resolve({ status: res.statusCode, text }));
  });
  req.on("error", reject); req.end(body);
});

/** Waits until the window shows a program's ask, and returns it. */
export const programAskShown = async (ctx, state, name) => {
  for (const deadline = Date.now() + 20_000; Date.now() < deadline; await pause(300)) {
    const read = await asWindow(ctx, state.seat, "browser_access.read", "query", {});
    const shown = read.status === 200 ? JSON.parse(read.text).asks?.find((item) => item.asker === "program") : undefined;
    if (shown) return { ask: shown, path: ctx.save(`${name}-window-ask.txt`, JSON.stringify(shown, null, 2)) };
  }
  fail("The window was never asked.", ctx.save(`${name}-no-ask.txt`, "No program ask showed in 20 seconds."));
};
