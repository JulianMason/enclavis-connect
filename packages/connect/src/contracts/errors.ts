export class C0BoundaryError extends Error {
  readonly code = "unsupported_in_c0" as const;

  constructor(operation: string) {
    super(`C0 exposes status only; ${operation} is reserved for a later milestone`);
    this.name = "C0BoundaryError";
  }
}
