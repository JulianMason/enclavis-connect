import type { ServerResponse } from "node:http";
import { randomBytes } from "node:crypto";
import type { ArtifactStore } from "../artifacts/local-owner.js";
import { createExpiringMap } from "../expiring-map.js";

type ArtifactTicket = { readonly artifactId: string; readonly digest: string; readonly live: () => boolean };
const ticketLifetimeMs = 60_000;
const tickets = createExpiringMap<ArtifactTicket>(ticketLifetimeMs, 1024);
// A ticket nobody redeems leaves once its time is up, even when no other ticket is asked for.
setInterval(() => tickets.prune(), ticketLifetimeMs).unref();

export const issueArtifactTicket = (artifacts: ArtifactStore | undefined, artifactId: string, live: () => boolean, grantRemainingMs: number): string | undefined => {
  const stored = artifacts?.readDelivery(artifactId);
  if (stored === undefined || grantRemainingMs <= 0) return undefined;
  const ticket = randomBytes(32).toString("base64url");
  tickets.set(ticket, { artifactId, digest: stored.sha256, live }, Math.min(ticketLifetimeMs, grantRemainingMs));
  return ticket;
};

export const redeemArtifactTicket = (ticket: string, artifactId: string, artifacts: ArtifactStore | undefined): boolean => {
  const held = tickets.get(ticket);
  if (held === undefined || held.artifactId !== artifactId || !held.live()) { tickets.delete(ticket); return false; }
  const stored = artifacts?.readDelivery(artifactId);
  if (stored === undefined || stored.sha256 !== held.digest) { tickets.delete(ticket); return false; }
  tickets.delete(ticket);
  return true;
};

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
