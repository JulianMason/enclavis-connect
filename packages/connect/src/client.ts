import { requestStatus } from "./internal/control/control-client.js";
import type { ControlStatusV1 } from "./contracts/types.js";

export interface ConnectClient {
  status(): Promise<ControlStatusV1>;
}

export const createConnectClient = (socketPath?: string): ConnectClient => ({
  status: () => requestStatus(socketPath),
});
