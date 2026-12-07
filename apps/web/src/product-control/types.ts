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
  /** Set by Connect when the page came in through the local network door, which refuses what only the computer itself may see. */
  readonly lan?: true;
}

/** Where a lifecycle change left the service. The Mac app sends stopped, ready or settling; the browser page sends settling. */
export type LifecycleTerminal = "stopped" | "ready" | "settling";
/** The answer to product.lifecycle. A failed change says where the service is now and why. */
export interface LifecycleAcceptedV1 {
  readonly schema: "LifecycleAcceptedV1";
  readonly action: string;
  readonly terminal: LifecycleTerminal;
  readonly status?: "failed";
  readonly reason?: string;
}
/** What the Mac app says, as a connect-lifecycle event, while it starts or stops the service. */
export interface LifecyclePhaseV1 { readonly action: string; readonly phase: "begun" | "settled" }

export type ProductStatus = ControlStatusV1;
export type ProductProjection = ProductProjectionV1;

export type UsageShare = { readonly action: "copy"; readonly png: Blob } | { readonly action: "save"; readonly name: string; readonly png: Blob } | { readonly action: "open"; readonly url: string };

export interface ControlTransport {
  readonly kind: "browser" | "tauri";
  status(): Promise<ProductStatus>;
  action<T>(envelope: ProductControlEnvelope): Promise<T>;
  /** Finder chooses the directory and the native host prepares the ordinary
   * packages.install plan without exposing a raw path to browser JavaScript. */
  prepareSkillImport(): Promise<unknown>;
  /** Saves a bounded usage export through the active host. Desktop owns the
   * native destination picker; the browser uses its ordinary download path. */
  exportUsage(name: string, body: string, mediaType: "text/csv" | "application/json"): Promise<"saved">;
  openAuthorization(url: string): Promise<boolean>;
  /** Desktop only: opens an app a fix button names, such as Ollama or Keychain Access. False when it is not on this Mac. */
  openApp?(name: "Ollama" | "LM Studio" | "Keychain Access"): Promise<boolean>;
  /** A usage card: copied as an image, saved to Downloads, or the one post or repository page opened. */
  shareUsage(share: UsageShare): Promise<void>;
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
