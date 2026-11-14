import { cpSync, createReadStream, lstatSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { extname, join, resolve } from "node:path";

import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

import { SERVICES } from "./vendor/integrations.js";

/* Two shells, one build. The website serves `dist` straight from a CDN, and
   Tauri bundles the same `dist` as its frontendDist. Nothing here may assume a
   server, because the desktop shell does not have one: relative base, no SSR,
   no runtime environment lookups. */

/* Where the marks are kept and where they are served from. See
   `src/ui/marks.ts`. */
const MARKS_DIR = resolve(import.meta.dirname, "assets/marks");
const MARKS_PATH = "/vendor/marks/";
/* The production tree carries exactly the marks something names: the mark of
   each catalogue row in vendor/integrations.js, and the hand set the data
   files name as `mark: "<file>"`. */
const MARK_FILE = /^[a-z0-9][a-z0-9.-]*\.(?:svg|png|jpg|ico)$/;
const HAND_MARK = /\bmark: "([^"]+)"/g;
const namedMarks = (): Set<string> => {
  const named = new Set<string>(SERVICES.flatMap((row) => (row[3] ? [row[3]] : [])));
  const data = resolve(import.meta.dirname, "src/data");
  for (const file of readdirSync(data, { recursive: true, encoding: "utf8" })) {
    if (!/\.tsx?$/.test(file) || /\.test\.tsx?$/.test(file)) continue;
    for (const [, mark] of readFileSync(join(data, file), "utf8").matchAll(HAND_MARK)) named.add(mark!);
  }
  return named;
};

/* The one test both the dev server and the build copy use: a mark is a bare
   mark file name that something names, standing as a plain file in the
   folder. A link, which could point anywhere on the disk, or anything else
   that is not a regular file is no mark. Gives the file, or nothing. */
const markFile = (name: string, named: Set<string>): string | undefined => {
  if (!MARK_FILE.test(name) || name.includes("..") || !named.has(name)) return undefined;
  const file = join(MARKS_DIR, name);
  return lstatSync(file, { throwIfNoEntry: false })?.isFile() === true ? file : undefined;
};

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
    const named = namedMarks();
    server.middlewares.use((req, res, next) => {
      const url = req.url?.split("?")[0] ?? "";
      if (!url.startsWith(MARKS_PATH)) return next();
      let name = "";
      try { name = decodeURIComponent(url.slice(MARKS_PATH.length)); } catch { /* no mark */ }
      const file = markFile(name, named);
      if (!file) {
        res.statusCode = 404;
        return res.end();
      }
      res.setHeader("content-type", TYPES[extname(name).toLowerCase()] ?? "application/octet-stream");
      res.setHeader("cache-control", "no-cache");
      return createReadStream(file).pipe(res);
    });
  },
});

/* A file in assets/marks that nothing names is not shipped, and a name that
   fails the mark test stops the build. */

const stageMarks = (): Plugin => ({
  name: "enclavis-marks-stage",
  apply: "build",
  closeBundle() {
    const output = resolve(import.meta.dirname, "dist/vendor/marks");
    mkdirSync(output, { recursive: true });
    const named = namedMarks();
    for (const name of named) {
      const source = markFile(name, named);
      if (!source) throw new Error(`a mark is named but is not a bare mark file name, or not a plain file: ${name}`);
      cpSync(source, join(output, name));
    }
  },
});

export default defineConfig({
  base: "./",
  plugins: [react(), marksInDev(), stageMarks()],
  server: { host: "127.0.0.1", port: 5173 },
  build: { outDir: "dist", target: "es2022", sourcemap: false },
});
