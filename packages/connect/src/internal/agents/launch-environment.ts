import { connectTokenEnvName, type AgentAdapter, type AgentLaunchEnvironmentRequestV1 } from "./agent-adapter.js";

const modelOriginEnvName = "ENCLAVIS_CONNECT_MODEL_ORIGIN";
const extensionEnvName = "ENCLAVIS_CONNECT_PI_EXTENSION";

/**
 * Build the child environment at the last possible moment. Adapter-specific
 * additions are deliberately ephemeral: this helper has no file or database
 * input/output and refuses an adapter that tries to replace Connect's own
 * grant or routing boundary.
 */
export const prepareAgentLaunchEnvironment = ({
  adapter,
  request,
  inherited,
  piExtensionPath,
}: {
  readonly adapter: AgentAdapter;
  readonly request: AgentLaunchEnvironmentRequestV1;
  readonly inherited: NodeJS.ProcessEnv;
  readonly piExtensionPath?: string;
}): NodeJS.ProcessEnv | undefined => {
  const additions = adapter.launchEnvironment?.(request);
  if (adapter.launchEnvironment !== undefined && additions === undefined) return undefined;
  if (additions !== undefined && [connectTokenEnvName, modelOriginEnvName, extensionEnvName].some((name) => Object.prototype.hasOwnProperty.call(additions, name))) return undefined;
  const environment: NodeJS.ProcessEnv = {
    ...inherited,
    [modelOriginEnvName]: request.modelOrigin,
    [connectTokenEnvName]: request.grantToken,
  };
  if (piExtensionPath !== undefined) environment[extensionEnvName] = piExtensionPath;
  if (additions !== undefined) Object.assign(environment, additions);
  return environment;
};
