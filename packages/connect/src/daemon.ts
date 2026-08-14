import { composeProductionHost, type ProductionHost } from "./internal/composition/compose.js";

export interface DaemonHandle {
  readonly host: ProductionHost;
  close(): Promise<void>;
}

export const startConnectDaemon = async (): Promise<DaemonHandle> => {
  const host = await composeProductionHost();
  return { host, close: host.close };
};
