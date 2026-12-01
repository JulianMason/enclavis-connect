import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { controlOpenApiDocument } from "../packages/connect/dist/internal/control/control-openapi.js";

// Built from the compiled descriptors, so run it after build:types.
const root = new URL("..", import.meta.url).pathname;
writeFileSync(join(root, "docs/contracts/connect-control-openapi.json"), `${JSON.stringify(controlOpenApiDocument(), null, 2)}\n`);
