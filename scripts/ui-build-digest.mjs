import { createHash } from "node:crypto";

export const digestUiFiles = (files) => createHash("sha256").update(files.map(({ name, content }) => `${name}\0${content}`).join("\0")).digest("hex");
