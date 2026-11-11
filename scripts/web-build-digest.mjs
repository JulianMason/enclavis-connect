import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { extname, join } from "node:path";

export const webUiFiles = (root, directory = root, prefix = "") => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
  const name = prefix ? `${prefix}/${entry.name}` : entry.name;
  const path = join(directory, entry.name);
  return entry.isDirectory() ? webUiFiles(root, path, name) : entry.isFile() && !name.endsWith(".map") ? [{ name, path }] : [];
});

export const digestWebUiFiles = (files) => files
  .slice().sort((left, right) => left.name.localeCompare(right.name))
  .reduce((hash, { name, path, content }) => hash.update(name).update("\0").update(content ?? readFileSync(path)).update("\0"), createHash("sha256"))
  .digest("hex");

export const webUiSize = (files) => files.reduce((total, file) => total + (file.content?.byteLength ?? readFileSync(file.path).byteLength), 0);

export const webUiMime = (name) => ({
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json; charset=utf-8", ".svg": "image/svg+xml", ".png": "image/png", ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg", ".ico": "image/x-icon", ".webp": "image/webp", ".gif": "image/gif", ".woff": "font/woff",
  ".woff2": "font/woff2", ".otf": "font/otf", ".txt": "text/plain; charset=utf-8",
}[extname(name).toLowerCase()] ?? "application/octet-stream");
