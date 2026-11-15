/* Sizing the pane window. Terminal takes the size it is asked for even past the
   edge of the screen, so the size is bounded by the screen the window is on,
   and a window the new size would push off that screen moves back onto it. */
import { constants } from "node:fs";
import { open } from "node:fs/promises";
import { execFileAsync } from "./herdr-command.js";

/** A pane window size, in character cells. */
export type WindowSize = { readonly columns: number; readonly rows: number };
type Rect = { readonly x: number; readonly y: number; readonly width: number; readonly height: number };

const LOOKUP_TIMEOUT_MS = 5_000;

/* The terminal's size in cells and in points, as Terminal reports it to the window's own terminal. */
const CELLS_SCRIPT = "use Fcntl; sysopen(my $h, $ARGV[0], O_RDONLY|O_NOCTTY) or exit 1; my $b = \"\\0\" x 8; ioctl($h, 0x40087468, $b) or exit 1; print join(' ', unpack('S4', $b));";
/* The on screen windows of one Terminal and the usable part of each screen, in the window list's top left points. */
const SCREENS_SCRIPT = `ObjC.import("CoreGraphics"); ObjC.import("AppKit");
function run(argv) {
  const pid = Number(argv[0]);
  const list = ObjC.castRefToObject($.CGWindowListCopyWindowInfo($.kCGWindowListOptionOnScreenOnly, 0)).js.map((item) => item.js);
  const windows = list.filter((item) => item.kCGWindowOwnerPID.js === pid && item.kCGWindowLayer.js === 0).map((item) => { const b = item.kCGWindowBounds.js; return { x: b.X.js, y: b.Y.js, width: b.Width.js, height: b.Height.js }; });
  const screens = $.NSScreen.screens.js;
  const top = screens[0].frame.size.height;
  const visible = screens.map((screen) => { const f = screen.visibleFrame; return { x: f.origin.x, y: top - f.origin.y - f.size.height, width: f.size.width, height: f.size.height }; });
  return JSON.stringify({ windows, visible });
}`;

const cellsOf = async (tty: string): Promise<{ readonly rows: number; readonly columns: number; readonly width: number; readonly height: number } | undefined> => {
  const { stdout } = await execFileAsync("/usr/bin/perl", ["-e", CELLS_SCRIPT, `/dev/${tty}`], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 1024, encoding: "utf8" });
  const [rows, columns, width, height] = stdout.trim().split(" ").map(Number);
  return [rows, columns, width, height].every((value) => Number.isSafeInteger(value) && value > 0) ? { rows, columns, width, height } : undefined;
};

const screensOf = async (terminalPid: number): Promise<{ readonly windows: readonly Rect[]; readonly visible: readonly Rect[] }> => {
  const { stdout } = await execFileAsync("/usr/bin/osascript", ["-l", "JavaScript", "-e", SCREENS_SCRIPT, String(terminalPid)], { timeout: LOOKUP_TIMEOUT_MS, maxBuffer: 64 * 1024, encoding: "utf8" });
  return JSON.parse(stdout) as { readonly windows: readonly Rect[]; readonly visible: readonly Rect[] };
};

/* The size the screen holds and, when the window would run off it, the move
   that brings it back, as the xterm window requests Terminal follows. A window
   is never made smaller than it is. Without the window's own frame, as when
   its Terminal shows more than one window, the size asked for is used. */
const placed = async (tty: string, terminalPid: number, wanted: WindowSize): Promise<string | undefined> => {
  const [cells, layout] = await Promise.all([cellsOf(tty), screensOf(terminalPid)]);
  const window = layout.windows.length === 1 ? layout.windows[0] : undefined;
  if (cells === undefined || window === undefined) return undefined;
  const cell = { width: cells.width / cells.columns, height: cells.height / cells.rows };
  const chrome = { width: window.width - cells.width, height: window.height - cells.height };
  const middle = { x: window.x + window.width / 2, y: window.y + window.height / 2 };
  const screen = layout.visible.find((rect) => middle.x >= rect.x && middle.x < rect.x + rect.width && middle.y >= rect.y && middle.y < rect.y + rect.height) ?? layout.visible[0];
  if (screen === undefined) return undefined;
  const columns = Math.max(cells.columns, Math.min(wanted.columns, Math.floor((screen.width - chrome.width) / cell.width)));
  const rows = Math.max(cells.rows, Math.min(wanted.rows, Math.floor((screen.height - chrome.height) / cell.height)));
  const x = Math.max(screen.x, Math.min(window.x, screen.x + screen.width - (chrome.width + columns * cell.width)));
  const y = Math.max(screen.y, Math.min(window.y, screen.y + screen.height - (chrome.height + rows * cell.height)));
  const move = x === window.x && y === window.y ? "" : `\u001b[3;${Math.round(x - screen.x)};${Math.round(y - screen.y)}t`;
  return `${move}\u001b[8;${rows};${columns}t`;
};

/**
 * Asks Terminal to size a pane window, by the xterm window requests written to
 * that window's own terminal, within the screen it is on. Terminal asks
 * nothing and the panes follow the new size. A screen Connect cannot read
 * leaves the size as asked.
 */
export const sizeWindow = async (tty: string, terminalPid: number, size: WindowSize): Promise<void> => {
  const request = await placed(tty, terminalPid, size).catch(() => undefined) ?? `\u001b[8;${size.rows};${size.columns}t`;
  try {
    const handle = await open(`/dev/${tty}`, constants.O_WRONLY | constants.O_NOCTTY);
    try { await handle.write(request); } finally { await handle.close(); }
  } catch { /* The window stays at Terminal's own size. */ }
};
