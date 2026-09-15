import { createHash } from "node:crypto";

export const uiFiles = ["index.html", "app.js", "agentcard-panel.js", "channel-panel.js", "desktop-connection-panel.js", "desktop-source-pickers.js", "render.js", "styles.css", "refresh-controller.js", "workbench-panel.js"];
export const digestUiFiles = (files) => createHash("sha256").update(files.map(({ name, content }) => `${name}\0${content}`).join("\0")).digest("hex");
