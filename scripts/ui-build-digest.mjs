import { createHash } from "node:crypto";

export const uiFiles = ["index.html", "agent-panel.js", "app.js", "mcp-app-boundary.js", "oauth-public-clients.js", "package-panel.js", "preset-directory.js", "render.js", "styles.css", "refresh-controller.js", "toolkit-panel.js", "model-provider-directory.js"];
export const digestUiFiles = (files) => createHash("sha256").update(files.map(({ name, content }) => `${name}\0${content}`).join("\0")).digest("hex");
