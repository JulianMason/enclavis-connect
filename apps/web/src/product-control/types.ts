import type { ControlStatusV1, ProductProjectionV1 } from "../../../../packages/connect/src/contracts/types";

export type ProductControlOperation = "query" | "prepare" | "commit" | "resume" | "present";

export interface ProductControlEnvelope {
  readonly schema: "connect.control.v1";
  readonly actionId: string;
  readonly operation: ProductControlOperation;
  readonly input: Record<string, unknown>;
}

export interface ProductControlError {
  readonly error: string;
  readonly detail?: string;
}

export interface ControlSession {
  readonly schema: "BrowserSessionV1";
  readonly token: string;
  readonly expiresInMs: number;
  readonly surfaceSessionId: string;
  readonly generation: number;
}

export type ProductStatus = ControlStatusV1;
export type ProductProjection = ProductProjectionV1;

export interface ControlTransport {
  readonly kind: "browser" | "tauri";
  status(): Promise<ProductStatus>;
  action<T>(envelope: ProductControlEnvelope): Promise<T>;
  /** Finder chooses the directory and the native host prepares the ordinary
   * packages.install plan without exposing a raw path to browser JavaScript. */
  prepareSkillImport(): Promise<unknown>;
  /** Saves a bounded usage export through the active host. Desktop owns the
   * native destination picker; the browser uses its ordinary download path. */
  exportUsage(name: string, body: string, mediaType: "text/csv" | "application/json"): Promise<"saved" | "cancelled">;
  openAuthorization(url: string): Promise<boolean>;
  /** Desktop only: why the service does not answer, and the ways to bring it back. */
  readonly service?: {
    diagnose(): Promise<string>;
    start(): Promise<void>;
    restart(): Promise<void>;
    /** What a reset of Connect's data moves, in the words of `enclavis-connect reset`. */
    resetPreview(): Promise<string>;
    /** Stops the service, moves its data into a backup folder, and starts it again. */
    reset(): Promise<void>;
    openLog(): Promise<void>;
    relaunch(): Promise<void>;
    quit(): Promise<void>;
  };
}
