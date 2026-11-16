/* The config a Herdr window Connect opens reads when the owner has none. */
import { access, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { dataDirectory } from "../persistence/owner-database.js";
import { writePrivateFile } from "../persistence/private-file.js";

/**
 * Herdr 0.9.5 shows its first run setup in a client whose config has no
 * `onboarding` key, and a config that does not exist has none
 * (`herdr --default-config`). A window Connect opens for an owner with no
 * Herdr config reads one that holds only `onboarding = false`, named through
 * HERDR_CONFIG_PATH (`herdr --help`), so the setup does not cover the panes.
 * An owner config, or a config path the owner set, is used as it is.
 */
export const connectClientConfig = async (environment: NodeJS.ProcessEnv): Promise<string | undefined> => {
  if (environment.HERDR_CONFIG_PATH !== undefined || environment.HOME === undefined) return undefined;
  const owner = join(environment.XDG_CONFIG_HOME ?? join(environment.HOME, ".config"), "herdr", "config.toml");
  try {
    await access(owner);
    return undefined;
  } catch { /* The owner has no Herdr config. */ }
  try {
    const directory = join(dataDirectory(), "runtime");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    return writePrivateFile(directory, "herdr-client.toml", "onboarding = false\n", 0o600);
  } catch {
    return undefined;
  }
};
