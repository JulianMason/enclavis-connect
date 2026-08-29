import { createHash } from "node:crypto";

export const uiFiles = ["index.html", "app.js", "preset-directory.js", "render.js", "styles.css", "refresh-controller.js", "model-provider-directory.js", "oauth-public-clients.js"];
export const digestUiFiles = (files) => createHash("sha256").update(files.map(({ name, content }) => `${name}\0${content}`).join("\0")).digest("hex");
