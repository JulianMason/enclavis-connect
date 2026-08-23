import { newQuickJSWASMModuleFromVariant } from "quickjs-emscripten-core";
import quickjsSinglefile = require("@jitl/quickjs-singlefile-cjs-release-sync");
import type { InvocationContinuationV1 } from "../../contracts/types.js";

/** The only host capabilities a code-mode program can ask the catalogue for. */
export interface CodeModeHost {
  search(input: unknown): Promise<unknown>;
  describe(input: unknown): Promise<unknown>;
  invoke(input: unknown): Promise<unknown>;
}

export interface CodeModeRun {
  readonly code: string;
  readonly budgetMs?: number;
}

export type CodeModeResult =
  | { readonly status: "completed"; readonly value: unknown }
  | { readonly status: "continuation"; readonly continuation: InvocationContinuationV1 }
  | { readonly status: "failed"; readonly message: string };

const maximumCodeBytes = 64 * 1024;
const maximumMemoryBytes = 16 * 1024 * 1024;
const maximumStackBytes = 512 * 1024;
const maximumBudgetMs = 30_000;

const errorMessage = (value: unknown): string => {
  if (value !== null && typeof value === "object" && "message" in value && typeof value.message === "string") return value.message.slice(0, 1_024);
  return String(value).slice(0, 1_024);
};
const continuation = (value: unknown): value is InvocationContinuationV1 => typeof value === "object" && value !== null && (value as { schema?: unknown }).schema === "InvocationContinuationV1" && (value as { status?: unknown }).status === "continuation" && typeof (value as { invocationId?: unknown }).invocationId === "string" && typeof (value as { continuationId?: unknown }).continuationId === "string" && (value as { continuationKind?: unknown }).continuationKind === "approval" && typeof (value as { decisionDigest?: unknown }).decisionDigest === "string" && typeof (value as { prompt?: unknown }).prompt === "string";

/**
 * Runs one program in a fresh QuickJS runtime.  The interpreter receives no
 * Node objects: its complete interface is the frozen `catalogue` object.  The
 * callback result is JSON on both sides, which prevents host handles and
 * credentials from ever crossing into the interpreter.
 */
export const runCodeMode = async (run: CodeModeRun, host: CodeModeHost): Promise<CodeModeResult> => {
  if (Buffer.byteLength(run.code, "utf8") > maximumCodeBytes) return { status: "failed", message: "code is larger than the 64 KiB limit" };
  const budgetMs = Math.max(100, Math.min(run.budgetMs ?? 10_000, maximumBudgetMs));
  const deadline = Date.now() + budgetMs;
  // The ordinary QuickJS package loads a sibling .wasm file through
  // `import.meta.url`. A packaged Node SEA has no such module URL or sibling
  // file. This pinned single-file variant embeds its WASM bytes, so the same
  // bounded runtime works in development and in the sealed daemon.
  const QuickJS = await newQuickJSWASMModuleFromVariant(quickjsSinglefile.default);
  const runtime = QuickJS.newRuntime();
  runtime.setMemoryLimit(maximumMemoryBytes);
  runtime.setMaxStackSize(maximumStackBytes);
  runtime.setInterruptHandler(() => Date.now() >= deadline);
  const context = runtime.newContext();
  const deferreds = new Set<ReturnType<typeof context.newPromise>>();
  let paused: InvocationContinuationV1 | undefined;
  try {
    const bridge = context.newFunction("__enclavis_catalogue_call", (operationHandle, inputHandle) => {
      const operation = context.getString(operationHandle);
      const rawInput = context.getString(inputHandle);
      const deferred = context.newPromise();
      deferreds.add(deferred);
      const invoke = operation === "search" ? host.search : operation === "describe" ? host.describe : operation === "invoke" ? host.invoke : undefined;
      if (invoke === undefined) {
        deferred.reject(context.newString("unknown catalogue operation"));
        return deferred.handle;
      }
      let input: unknown;
      try { input = JSON.parse(rawInput); } catch { deferred.reject(context.newString("catalogue input must be JSON")); return deferred.handle; }
      void invoke(input).then(
        (value) => {
          if (continuation(value)) { paused = value; deferred.reject(context.newString("catalogue invocation is awaiting owner approval")); return; }
          try { deferred.resolve(context.newString(JSON.stringify(value))); }
          catch { deferred.reject(context.newString("catalogue result cannot be represented as JSON")); }
        },
        () => deferred.reject(context.newString("catalogue operation failed")),
      );
      return deferred.handle;
    });
    context.setProp(context.global, "__enclavis_catalogue_call", bridge);
    bridge.dispose();
    const prepared = context.evalCode(`
      const catalogue = Object.freeze({
        search: (input) => __enclavis_catalogue_call("search", JSON.stringify(input)).then(JSON.parse),
        describe: (input) => __enclavis_catalogue_call("describe", JSON.stringify(input)).then(JSON.parse),
        invoke: (input) => __enclavis_catalogue_call("invoke", JSON.stringify(input)).then(JSON.parse)
      });
      globalThis.__enclavis_result_state = { settled: false, value: undefined, error: undefined };
      globalThis.__enclavis_result = (async () => {
        const fetch = undefined, process = undefined, require = undefined, Date = undefined;
        const Math = Object.freeze({ ...globalThis.Math, random: undefined });
        ${run.code}
      })();
      globalThis.__enclavis_result.then((value) => { globalThis.__enclavis_result_state.value = value; globalThis.__enclavis_result_state.settled = true; }, (error) => { globalThis.__enclavis_result_state.error = String(error); globalThis.__enclavis_result_state.settled = true; });
    `, "enclavis-code-mode.js");
    if (prepared.error) { const error = context.dump(prepared.error); prepared.error.dispose(); return { status: "failed", message: errorMessage(error) }; }
    prepared.value.dispose();
    for (;;) {
      const inspected = context.evalCode("JSON.stringify(globalThis.__enclavis_result_state)");
      if (inspected.error) { const error = context.dump(inspected.error); inspected.error.dispose(); return { status: "failed", message: errorMessage(error) }; }
      const raw = context.getString(inspected.value); inspected.value.dispose();
      let state: { settled?: unknown; value?: unknown; error?: unknown };
      try { state = JSON.parse(raw) as { settled?: unknown; value?: unknown; error?: unknown }; } catch { return { status: "failed", message: "code result could not be represented as JSON" }; }
      if (paused !== undefined) return { status: "continuation", continuation: paused };
      if (state.settled === true) return state.error === undefined ? { status: "completed", value: state.value } : { status: "failed", message: errorMessage(state.error) };
      if (Date.now() >= deadline) return { status: "failed", message: `code exceeded its ${budgetMs}ms budget` };
      runtime.executePendingJobs();
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
  } catch (error) { return { status: "failed", message: errorMessage(error) }; }
  finally {
    for (const deferred of deferreds) if (deferred.alive) deferred.dispose();
    context.dispose(); runtime.dispose();
  }
};
