export class BoundedOperationError extends Error {
  code: "ERR_BOUNDED_TIMEOUT";
  label: string;
  timeoutMs: number;
}

export function runOwnedCommand(file: string, args?: readonly string[], options?: Record<string, unknown>): Promise<string>;
export function runBounded<T>(label: string, timeoutMs: number, operation: () => Promise<T>, options?: Record<string, unknown>): Promise<T>;
export function spawnOwnedChild(file: string, args?: readonly string[], options?: Record<string, unknown>): import("node:child_process").ChildProcess;
export function terminateOwnedChild(child: import("node:child_process").ChildProcess, options?: Record<string, unknown>): Promise<{ escalated: boolean }>;
export function signalLeasedProcess(lease: { pid: number; executable: string; startGeneration: string; serviceIdentity: string }, signal: NodeJS.Signals, validate: (lease: unknown) => boolean | Promise<boolean>): Promise<void>;
export function requestText(options: Record<string, unknown>): Promise<{ status: number; body: string }>;
export function requestJson(options: Record<string, unknown>): Promise<unknown>;
export function assertOwnedDirectory(path: string, prefix: string): string;
export function removeOwnedDirectory(path: string, prefix: string): void;
