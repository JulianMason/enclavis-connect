import { CodeMode, Tool, toolError } from "@opencode-ai/codemode"
import { Effect } from "effect"

export type ConductorHost = {
  readonly search: (input: unknown) => Promise<unknown>
  readonly describe: (input: unknown) => Promise<unknown>
  readonly invoke: (input: unknown) => Promise<unknown>
  /** Stand ins for a connection's sealed sign in fields; the program never holds a secret. */
  readonly credentials?: (input: unknown) => Promise<unknown>
  /** Outbound HTTP through the connection's egress owner, which swaps a stand in for its secret. */
  readonly fetch?: (input: unknown) => Promise<unknown>
}

export type ConductorRequest = {
  readonly code: string
  readonly timeoutMs?: number
  readonly maxToolCalls?: number
  readonly maxOutputBytes?: number
}

export type ConductorResult =
  | { readonly status: "completed"; readonly value: unknown }
  | { readonly status: "continuation"; readonly continuation: ConductorContinuationV1 }
  | { readonly status: "failed"; readonly message: string }

export type ConductorContinuationV1 = {
  readonly schema: "InvocationContinuationV1"
  readonly status: "continuation"
  readonly invocationId: string
  readonly continuationId: string
  readonly continuationKind: "approval" | "authorization"
  readonly decisionDigest: string
  readonly prompt: string
}

const jsonObject = { type: "object", additionalProperties: true } as const
const errorMessage = (error: unknown): string => error instanceof Error ? error.message.slice(0, 1_024) : String(error).slice(0, 1_024)
const isContinuation = (value: unknown): value is ConductorContinuationV1 => {
  if (typeof value !== "object" || value === null) return false
  const candidate = value as Partial<ConductorContinuationV1>
  return candidate.schema === "InvocationContinuationV1" && candidate.status === "continuation" &&
    typeof candidate.invocationId === "string" && typeof candidate.continuationId === "string" &&
    (candidate.continuationKind === "approval" || candidate.continuationKind === "authorization") &&
    typeof candidate.decisionDigest === "string" && typeof candidate.prompt === "string"
}

const tool = (name: string, execute: (input: unknown) => Promise<unknown>) => Tool.make({
  description: `Call the Connect catalogue ${name} operation.`,
  input: jsonObject,
  output: jsonObject,
  // A refusal from Connect reaches the program as its own sentence; any other host error stays the interpreter's generic failure.
  execute: (input: unknown) => Effect.tryPromise({ try: () => execute(input), catch: (error) => error instanceof Error && error.name === "ConnectRefusal" ? toolError(error.message) : error }),
})

/**
 * Runs the source-pinned OpenCode interpreter with only the three Catalogue
 * callbacks supplied by the host. The interpreter owns syntax and limits;
 * Connect retains authority, persistence and effect settlement in the callbacks.
 */
export const runConductor = async (request: ConductorRequest, host: ConductorHost): Promise<ConductorResult> => {
  let continuation: ConductorContinuationV1 | undefined
  const call = (operation: keyof ConductorHost, execute: (input: unknown) => Promise<unknown>) => tool(operation, async (input) => {
    const value = await execute(input)
    if (isContinuation(value)) {
      continuation = value
      throw new Error("catalogue invocation is awaiting owner approval")
    }
    return value
  })
  try {
    const runtime = CodeMode.make({
      tools: { catalogue: { search: call("search", host.search), describe: call("describe", host.describe), invoke: call("invoke", host.invoke),
        ...(host.credentials === undefined ? {} : { credentials: call("credentials", host.credentials) }),
        ...(host.fetch === undefined ? {} : { fetch: call("fetch", host.fetch) }) } },
      limits: { timeoutMs: request.timeoutMs, maxToolCalls: request.maxToolCalls, maxOutputBytes: request.maxOutputBytes },
    })
    const result = await Effect.runPromise(runtime.execute(`const catalogue = tools.catalogue;\n${request.code}`))
    if (continuation !== undefined) return { status: "continuation", continuation }
    return result.ok ? { status: "completed", value: result.value } : { status: "failed", message: result.error.message }
  } catch (error) {
    if (continuation !== undefined) return { status: "continuation", continuation }
    return { status: "failed", message: errorMessage(error) }
  }
}
