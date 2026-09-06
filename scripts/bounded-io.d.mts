import type { ChildProcess, SpawnOptions } from "node:child_process";
import type { RequestOptions } from "node:http";

export type JsonValue = boolean | number | string | null | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface OwnedCommandOptions extends SpawnOptions {
  readonly label?: string;
  readonly timeoutMs?: number;
  readonly gracefulMs?: number;
  readonly hardMs?: number;
  readonly maxBuffer?: number;
  readonly encoding?: BufferEncoding;
  readonly signal?: AbortSignal;
  readonly scope?: LifecycleScope;
  readonly settlementBudget?: SettlementBudget;
}

export interface BoundedOptions {
  readonly cleanupMs?: number;
  readonly onTimeout?: (timeout: BoundedOperationError) => void | Promise<void>;
  readonly signal?: AbortSignal;
}

export interface OwnershipLease {
  readonly pid: number;
  readonly executable: string;
  readonly startGeneration: string;
  readonly serviceIdentity: string;
}

export interface TextRequestOptions {
  readonly label: string;
  readonly timeoutMs: number;
  readonly requestOptions: RequestOptions;
  readonly body?: string;
  readonly maxBuffer?: number;
  readonly signal?: AbortSignal;
}

export interface JsonRequestOptions {
  readonly host?: string;
  readonly port: number;
  readonly path: string;
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
}

export class BoundedOperationError extends Error {
  code: "ERR_BOUNDED_TIMEOUT";
  label: string;
  timeoutMs: number;
}

export type LifecycleContext = { readonly reason?: Error; readonly signal: AbortSignal; readonly deadlineMs: number; readonly cleanupDeadlineMs: number };
export type LifecycleDisposer = (context: LifecycleContext) => void | Promise<void>;
export type LifecycleSettlement = { readonly label: string; readonly reason?: Error; readonly failures: Error[]; readonly quiescent: boolean };
export type LifecycleHandle = { readonly label: string; readonly active: boolean; readonly cancelled: boolean; readonly error?: Error; readonly settled: Promise<void>; release(): Promise<void>; replace(disposer: LifecycleDisposer): void };
export type SettlementBudget = { readonly label: string; readonly workDeadlineMs: number; readonly settlementDeadlineMs: number; readonly hardEscalationDeadlineMs: number; readonly terminalDeadlineMs: number; readonly cleanupMs: number; readonly hardMs: number; readonly terminalMs: number };
export type LifecycleScope = {
  readonly label: string;
  readonly deadlineMs: number;
  readonly cleanupMs: number;
  readonly settlementDeadlineMs: number;
  readonly hardEscalationDeadlineMs: number;
  readonly terminalDeadlineMs: number;
  readonly budget: SettlementBudget;
  readonly signal: AbortSignal;
  readonly reason?: Error;
  readonly disposed: boolean;
  remainingMs(): number;
  throwIfCancelled(): void;
  register(label: string, disposer: LifecycleDisposer): LifecycleHandle;
  acquire<T>(acquisition: () => T | Promise<T>, label: string, disposer: (value: T, context: LifecycleContext) => void | Promise<void>): Promise<{ value: T; handle: LifecycleHandle }>;
  cancel(reason?: Error): Promise<LifecycleSettlement>;
  dispose(reason?: Error): Promise<LifecycleSettlement>;
  terminal(): Promise<LifecycleSettlement>;
};

export function settlementHealthy(settlement: LifecycleSettlement | undefined): boolean;

export function absoluteDeadline(value: string | number | undefined, fallbackMs: number, label?: string): number;
export function layeredDeadline(inherited: string | number | undefined, fallbackMs: number, cleanupMs: number, label?: string): number;
export function createSettlementBudget(options: Partial<SettlementBudget> & { label?: string; workDeadlineMs: number; settlementDeadlineMs: number; hardEscalationDeadlineMs: number; terminalDeadlineMs: number }): SettlementBudget;
export function rootSettlementBudget(options: { label?: string; timeoutMs: number; cleanupMs?: number }): SettlementBudget;
export function childSettlementBudget(parent: SettlementBudget | LifecycleScope, options?: { label?: string; workMs?: number; cleanupMs?: number; hardMs?: number; terminalMs?: number }): SettlementBudget;
export function settlementBudgetFromEnvironment(environment?: Record<string, string | undefined>, options?: { label?: string; fallbackMs?: number; cleanupMs?: number }): SettlementBudget;
export function createLifecycleScope(options: { label: string; deadlineMs?: number; workDeadlineMs?: number; cleanupMs?: number; settlementDeadlineMs?: number; hardEscalationDeadlineMs?: number; terminalDeadlineMs?: number; settlementBudget?: SettlementBudget; budget?: SettlementBudget; handleSignals?: boolean }): LifecycleScope;
export function createLifecycleScope(label: string, deadlineMs: number, options?: { cleanupMs?: number; handleSignals?: boolean }): LifecycleScope;
export function runOwnedCommand(file: string, args?: readonly string[], options?: OwnedCommandOptions): Promise<string>;
export function runBounded<T>(label: string, timeoutMs: number, operation: () => Promise<T>, options?: BoundedOptions): Promise<T>;
export function spawnOwnedChild(file: string, args?: readonly string[], options?: OwnedCommandOptions): ChildProcess;
export function terminateOwnedChild(child: ChildProcess, options?: OwnedCommandOptions & { settlementDeadlineMs?: number; hardEscalationDeadlineMs?: number; terminalDeadlineMs?: number }): Promise<{ escalated: boolean }>;
export function signalLeasedProcess(lease: OwnershipLease, signal: NodeJS.Signals, validate: (lease: OwnershipLease) => boolean | Promise<boolean>): Promise<void>;
export function requestText(options: TextRequestOptions): Promise<{ status: number; body: string }>;
export function requestJson(options: JsonRequestOptions): Promise<JsonValue>;
export function assertOwnedDirectory(path: string, prefix: string): string;
export function removeOwnedDirectory(path: string, prefix: string): void;
