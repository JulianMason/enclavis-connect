import { cpSync, createReadStream, existsSync, mkdirSync } from "node:fs";
import { extname, join, resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/* Two shells, one build. The website serves `dist` straight from a CDN, and
   Tauri bundles the same `dist` as its frontendDist. Nothing here may assume a
   server, because the desktop shell does not have one: relative base, no SSR,
   no runtime environment lookups. */

/* Where the marks are kept and where they are served from. They sit outside
   `public/` on purpose, so no build can sweep 11 MB of other people's logos
   into a bundle by accident. See `src/ui/marks.ts`. */
const MARKS_DIR = resolve(import.meta.dirname, "assets/marks");
const MARKS_PATH = "/vendor/marks/";
const INITIAL_MARKS = [
  "github.com.png", "jira.com.ico", "linear.app.png", "notion.com.png", "sentry.io.ico", "slack.com.jpg", "zoom.com.jpg",
];

const TYPES: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".svg": "image/svg+xml",
  ".ico": "image/x-icon",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

/* In development the marks are served off the disk at the same path the CDN
   will answer on, so a developer never needs an account or a network to see the
   catalogue. Nothing here runs in a build. */
const marksInDev = (): Plugin => ({
  name: "enclavis-marks",
  apply: "serve",
  configureServer(server) {
    server.middlewares.use((req, res, next) => {
      const url = req.url?.split("?")[0] ?? "";
      if (!url.startsWith(MARKS_PATH)) return next();
      const name = decodeURIComponent(url.slice(MARKS_PATH.length));
      /* A name out of the fixtures, never a path: anything with a separator in
         it is a traversal attempt, not a mark. */
      if (!name || name.includes("/") || name.includes("\\") || name.includes("..")) {
        res.statusCode = 400;
        return res.end();
      }
      const file = join(MARKS_DIR, name);
      if (!existsSync(file)) {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader("content-type", TYPES[extname(name).toLowerCase()] ?? "application/octet-stream");
      res.setHeader("cache-control", "no-cache");
      return createReadStream(file).pipe(res);
    });
  },
});

/* Copy the small set used by the initial projections into the same production
   tree. Other catalogue marks degrade to deterministic initials in the UI;
   production never depends on a public CDN or network fallback. */
const stageMarks = (): Plugin => ({
  name: "enclavis-marks-stage",
  apply: "build",
  closeBundle() {
    const output = resolve(import.meta.dirname, "dist/vendor/marks");
    mkdirSync(output, { recursive: true });
    for (const name of INITIAL_MARKS) {
      const source = join(MARKS_DIR, name);
      if (existsSync(source)) cpSync(source, join(output, name));
    }
  },
});

export default defineConfig({
  base: "./",
  plugins: [react(), marksInDev(), stageMarks()],
  server: { host: "127.0.0.1", port: 5173 },
  build: { outDir: "dist", target: "es2022", sourcemap: false },
});
