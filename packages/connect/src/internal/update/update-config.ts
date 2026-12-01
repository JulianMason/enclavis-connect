import { isAbsolute } from "node:path";
import { loopbackHost } from "../agents/adapters/local-address.js";
import { connectEnvironment } from "../lifecycle/connect-environment.js";

export interface AppUpdateConfigV1 {
  /** True only in a build made with ENCLAVIS_RELEASE_MODE=production; the key and address are then fixed at build time. */
  readonly releaseMode: boolean;
  readonly manifestUrl: string;
  readonly publicKey: string;
  readonly installPath: string;
}

/** Why an update check or update stopped, for a window to give its cause and fix in its own words. Only causes a window words for itself are named. */
export type AppUpdateReasonV1 = "update_address_insecure" | "download_insecure" | "plan_withdrawn" | "owner_denied";
export type AppUpdateConfigResultV1 = { readonly status: "ready"; readonly config: AppUpdateConfigV1 } | { readonly status: "unavailable"; readonly reason: string; readonly reasonCode?: AppUpdateReasonV1 };

const unavailable = (reason: string, reasonCode?: AppUpdateReasonV1): AppUpdateConfigResultV1 => ({ status: "unavailable", reason, ...(reasonCode === undefined ? {} : { reasonCode }) });

/** Updates travel over HTTPS. Only a scratch build may use plain HTTP, and only to this machine. */
export const updateTransportAllowed = (url: URL, releaseMode: boolean): boolean => url.protocol === "https:" || (!releaseMode && url.protocol === "http:" && loopbackHost(url.hostname));
const text = (value: unknown): string | undefined => typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

/**
 * A release build carries its updater settings in the binary (scripts/build-daemon.mjs),
 * so nothing in the environment can point it at another key or server. Any
 * other build reads them from the environment, which is how a scratch install
 * is tested.
 */
export const appUpdateConfig = (): AppUpdateConfigResultV1 => {
  const baked = process.env.ENCLAVIS_CONNECT_RELEASE_UPDATE;
  let manifestUrl: string | undefined;
  let publicKey: string | undefined;
  const releaseMode = baked !== undefined;
  if (releaseMode) {
    try {
      const parsed = JSON.parse(baked) as Record<string, unknown>;
      manifestUrl = text(parsed.manifestUrl); publicKey = text(parsed.publicKey);
    } catch { return unavailable("This build's update settings cannot be read, so Connect cannot check for updates. Install Connect again to fix it."); }
  } else {
    manifestUrl = text(connectEnvironment.updateManifestUrl());
    publicKey = text(connectEnvironment.updatePublicKey());
  }
  if (manifestUrl === undefined || publicKey === undefined) return unavailable("This build of Connect does not check for updates. To update, install the newest Connect the way you installed this one.");
  let url: URL;
  try { url = new URL(manifestUrl); } catch { return unavailable("The update address is not valid."); }
  if (!updateTransportAllowed(url, releaseMode)) return unavailable("The update address must use HTTPS.", "update_address_insecure");
  const installPath = text(process.env.ENCLAVIS_CONNECT_INSTALL_PATH);
  if (installPath === undefined || !isAbsolute(installPath) || !installPath.endsWith(".app")) return unavailable("Connect was not started from its app, so it cannot update itself. Update it the way it was installed.");
  // macOS runs a downloaded app that was not moved out of its disk image or download folder from a temporary read only copy.
  if (installPath.startsWith("/Volumes/") || installPath.includes("/AppTranslocation/")) return unavailable("Drag Enclavis Connect to your Applications folder and open it from there. Then it can update itself.");
  return { status: "ready", config: { releaseMode, manifestUrl, publicKey, installPath } };
};
