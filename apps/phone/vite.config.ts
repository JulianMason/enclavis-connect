import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { defineConfig, type Plugin } from "vite";

/* The page served from the relay host is trusted code, so the build names itself: index.html pins
   every hashed file, and its own SHA-256 is what the Connect window shows the owner. */
const buildHash = (): Plugin => ({
  name: "enclavis-phone-build-hash",
  apply: "build",
  writeBundle(options) {
    const page = readFileSync(join(options.dir ?? "dist", "index.html"));
    console.log(`phone build sha256 ${createHash("sha256").update(page).digest("hex")}`);
  },
});

export default defineConfig({
  base: "/",
  plugins: [buildHash()],
  server: { host: "127.0.0.1", port: 5174 },
  build: { outDir: "dist", target: "es2022", sourcemap: false },
});
