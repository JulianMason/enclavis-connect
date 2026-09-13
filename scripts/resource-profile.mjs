import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";

const profilePaths = [
  joinProfile("resource-profile-v1.json"),
  joinProfile("resource-profile-v2.json"),
  joinProfile("resource-profile-v3.json"),
];

function joinProfile(name) {
  return new URL(`../docs/live-proof/${name}`, import.meta.url).pathname;
}

const sha = (value) => createHash("sha256").update(value).digest("hex");
const profiles = profilePaths.map((path) => {
  const bytes = readFileSync(path);
  return { path, digest: sha(bytes), value: JSON.parse(bytes) };
});
const profilesByDigest = new Map(profiles.map((profile) => [profile.digest, profile.value]));

export const currentResourceProfile = profiles.at(-1).value;
export const currentResourceProfilePath = profiles.at(-1).path;
export const resourceProfileDigests = new Set(profilesByDigest.keys());
export const resourceProfileForDigest = (digest) => profilesByDigest.get(digest);
export const isKnownResourceProfileDigest = (digest) => resourceProfileDigests.has(digest);
