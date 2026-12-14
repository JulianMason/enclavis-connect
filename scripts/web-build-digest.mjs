import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export const webUiFiles = (root, directory = root, prefix = "") => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const name = prefix ? `${prefix}/${entry.name}` : entry.name;
  const path = join(directory, entry.name);
  if (!entry.isDirectory() && !entry.isFile()) throw new Error(`Unexpected shared UI entry: ${name}`);
  return entry.isDirectory() ? webUiFiles(root, path, name) : !name.endsWith(".map") ? [{ name, path }] : [];
});

// Match apps/desktop/src-tauri/build.rs: UTF-8 byte order, NUL between fields.
export const digestWebUiFiles = (files) => {
  if (!files.length) throw new Error("Shared UI asset tree is empty");
  const hash = createHash("sha256");
  const sorted = files.slice().sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));
  for (const [index, { name, path, content }] of sorted.entries()) {
    if (index) hash.update("\0");
    hash.update(name).update("\0").update(content ?? readFileSync(path));
  }
  return hash.digest("hex");
};

export const webUiSize = (files) => files.reduce((total, file) => total + (file.content?.byteLength ?? readFileSync(file.path).byteLength), 0);

export const webUiMime = (name) => ({
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".webp": "image/webp", ".gif": "image/gif", ".woff": "font/woff",
  ".woff2": "font/woff2", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8",
}[extname(name).toLowerCase()] ?? "application/octet-stream");
