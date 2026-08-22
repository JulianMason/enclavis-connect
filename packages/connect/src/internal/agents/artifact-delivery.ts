import type { ServerResponse } from "node:http";
import type { ArtifactStore } from "../artifacts/local-owner.js";

/** Serves immutable bytes only after the endpoint's grant check has passed. */
export const deliverArtifact = (response: ServerResponse, artifacts: ArtifactStore | undefined, artifactId: string): void => {
  const stored = artifacts?.readDelivery(artifactId);
  if (stored === undefined) {
    const body = JSON.stringify({ error: { message: "This artifact is unavailable.", type: "not_found" } });
    response.writeHead(404, { "content-type": "application/json", "content-length": Buffer.byteLength(body), "cache-control": "no-store", "x-content-type-options": "nosniff" });
    response.end(body);
    return;
  }
  response.writeHead(200, {
    "content-type": stored.mediaType,
    "content-length": stored.bytes.byteLength,
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "content-disposition": "attachment",
    etag: `"${stored.sha256}"`,
  });
  response.end(stored.bytes);
};
