import { CodeMode, Tool, toolError } from "@opencode-ai/codemode"
import { Effect } from "effect"

export type ConductorHost = {
  readonly search?: (input: unknown) => Promise<unknown>
  readonly describe?: (input: unknown) => Promise<unknown>
  readonly invoke?: (input: unknown) => Promise<unknown>
  /** Saves a tool the program built; it waits for the person and is not callable until they make it live. */
  readonly propose?: (input: unknown) => Promise<unknown>
  /** Saves a schedule for a built tool; it waits for the person and does not run until they turn it on. */
  readonly proposeSchedule?: (input: unknown) => Promise<unknown>
  /** One of Connect's own tools the harness reaches only from a program: { name, input }, answered as a direct call is. */
  readonly tool?: (input: unknown) => Promise<unknown>
  /** Stand ins for a connection's sealed sign in fields; the program never holds a secret. */
  readonly credentials?: (input: unknown) => Promise<unknown>
  /** Outbound HTTP through the connection's egress owner, which swaps a stand in for its secret. */
  readonly fetch?: (input: unknown) => Promise<unknown>
  /** Saved step results: { name, options } reads one and plans its tries, { name, token, value } saves one. The program sees catalogue.step(name, options?, run). */
  readonly step?: (input: unknown) => Promise<unknown>
  /** Starts a try of a step ({ name }) or ends one ({ name, token }). */
  readonly attempt?: (input: unknown) => Promise<unknown>
  /** Waits ms, or with a token until that try ends or the ms run out. */
  readonly wait?: (input: unknown) => Promise<unknown>
  /** A saved wake time: the program sees catalogue.sleep(name, ms) and catalogue.sleepUntil(name, time). */
  readonly sleep?: (input: unknown) => Promise<unknown>
  /** The tool's own store: { op: "sql", query, params } or { op: "get" | "set" | "delete" | "list", key, value, prefix }. The program sees catalogue.sql and catalogue.kv. */
  readonly data?: (input: unknown) => Promise<unknown>
  /** An event the tool sends: { name, data, id? }. The program sees catalogue.emit(name, data, { id }); Connect keeps it only if the run finishes. */
  readonly emit?: (input: unknown) => Promise<unknown>
  /** Runs of the same built tool: { op: "start" | "get" | "list" | "stop", ... }. The program sees catalogue.runs.start, get, list and stop. */
  readonly runs?: (input: unknown) => Promise<unknown>
}

export type ConductorRequest = {
  readonly code: string
  /** A JSON value the program reads as `input`, for a built tool's arguments. */
  readonly input?: unknown
  readonly timeoutMs?: number
  readonly maxOutputBytes?: number
  /** Ends the program at once, even in a loop that calls nothing; the abort reason is the message it ends with. */
  readonly signal?: AbortSignal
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

const operations = ["search", "describe", "invoke", "propose", "proposeSchedule", "tool", "credentials", "fetch", "step", "attempt", "wait", "sleep", "data", "emit", "runs"] as const
const stepOperations = new Set<string>(["step", "attempt", "wait", "sleep", "data", "emit", "runs"])
const emitTool = `emit: async (name, data, options) => { await tools.catalogue.emit({ ...(options ?? {}), name, data: data === undefined ? null : data }); }, `
/* catalogue.runs.start({ action?, input, key? }) starts a run of the same tool; a key starts it once. */
const runTools = `runs: {
    start: async (request) => tools.catalogue.runs({ ...(request ?? {}), op: "start" }),
    get: async (runId) => tools.catalogue.runs({ op: "get", runId }),
    list: async (request) => tools.catalogue.runs({ ...(request ?? {}), op: "list" }),
    stop: async (runId) => tools.catalogue.runs({ op: "stop", runId }),
  }, `
/* catalogue.sql(query, values) gives { rows, changes, lastId }; catalogue.kv keeps JSON values by key. */
const dataTools = `sql: async (query, values) => tools.catalogue.data({ op: "sql", query, params: values }),
  kv: {
    get: async (key) => (await tools.catalogue.data({ op: "get", key })).value,
    set: async (key, value) => { await tools.catalogue.data({ op: "set", key, value }); },
    delete: async (key) => (await tools.catalogue.data({ op: "delete", key })).deleted,
    list: async (prefix) => (await tools.catalogue.data({ op: "list", prefix })).items,
  }, `
/*
 * catalogue.step(name, options?, run): a saved result returns in place of
 * running it again, and a name used again in the same run is a new step.
 * Each try gets its own fetch; a try that runs out of time loses it, so it
 * cannot send late. A thrown catalogue.nonRetryable(message) ends the tries.
 */
const stepPrefix = `const stepsSeen = {};
const stepName = (named) => { const seen = (stepsSeen[named] ?? 0) + 1; stepsSeen[named] = seen; return seen === 1 ? named : \`\${named} \${seen}\`; };
const stepTools = {
  nonRetryable: (message) => Object.assign(new Error(message), { nonRetryable: true }),
  sleep: (named, ms) => tools.catalogue.sleep({ name: stepName(named), ms }),
  sleepUntil: (named, at) => tools.catalogue.sleep({ name: stepName(named), until: typeof at === "number" ? at : new Date(at).getTime() }),
  step: async (named, second, third) => {
    const run = third === undefined ? second : third;
    const name = stepName(named);
    const plan = await tools.catalogue.step({ name, options: third === undefined ? {} : second });
    if (plan.done) return plan.value;
    for (;;) {
      const begun = await tools.catalogue.attempt({ name });
      const step = { fetch: (request) => tools.catalogue.fetch({ ...request, attempt: begun.token }) };
      let outcome;
      try { outcome = await Promise.race([run(step).then((value) => ({ value: value === undefined ? null : value })), tools.catalogue.wait({ ms: plan.timeout, token: begun.token }).then(() => ({ late: true }))]); } catch (error) { outcome = { error }; }
      if (outcome.late !== true && outcome.error === undefined) { await tools.catalogue.step({ name, token: begun.token, value: outcome.value }); return outcome.value; }
      const ended = await tools.catalogue.attempt({ name, token: begun.token });
      const failure = outcome.late === true ? new Error(\`The step \${name} ran longer than \${plan.timeout} ms.\`) : outcome.error;
      if (ended.retry !== true || failure?.nonRetryable === true || begun.attempt > plan.limit) throw failure;
      await tools.catalogue.wait({ name, ms: plan.backoff === "constant" ? plan.delay : plan.backoff === "linear" ? plan.delay * begun.attempt : plan.delay * Math.pow(2, begun.attempt - 1) });
    }
  },
};
`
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
 * Runs the source-pinned OpenCode interpreter with only the Catalogue
 * callbacks supplied by the host. The interpreter owns syntax and limits;
 * Connect retains authority, persistence and effect settlement in the callbacks.
 */
export const runConductor = async (request: ConductorRequest, host: ConductorHost): Promise<ConductorResult> => {
  let continuation: ConductorContinuationV1 | undefined
  const call = (operation: keyof ConductorHost, execute: (input: unknown) => Promise<unknown>) => tool(operation, async (input) => {
    const value = await execute(input)
    // Only this program's own child call pauses it. Any other operation may read another call's pending approval as data.
    if (operation === "invoke" && isContinuation(value)) {
      continuation = value
      throw new Error("catalogue invocation is awaiting owner approval")
    }
    return value
  })
  try {
    const runtime = CodeMode.make({
      tools: { catalogue: Object.fromEntries(operations.flatMap((operation) => {
        const execute = host[operation]
        return execute === undefined ? [] : [[operation, call(operation, execute)]]
      })) },
      limits: { timeoutMs: request.timeoutMs, maxOutputBytes: request.maxOutputBytes },
    })
    const plain = operations.filter((operation) => !stepOperations.has(operation) && host[operation] !== undefined).map((operation) => `${operation}: tools.catalogue.${operation}, `).join("")
    const catalogue = host.step === undefined && host.data === undefined && host.emit === undefined && host.runs === undefined ? "const catalogue = tools.catalogue;\n"
      : `${host.step === undefined ? "" : stepPrefix}const catalogue = { ${plain}${host.data === undefined ? "" : dataTools}${host.emit === undefined ? "" : emitTool}${host.runs === undefined ? "" : runTools}${host.step === undefined ? "" : "...stepTools"} };\n`
    const result = await Effect.runPromise(runtime.execute(`${catalogue}${request.input === undefined ? "" : `const input = ${JSON.stringify(request.input)};\n`}${request.code}`), { signal: request.signal })
    if (continuation !== undefined) return { status: "continuation", continuation }
    return result.ok ? { status: "completed", value: result.value } : { status: "failed", message: result.error.message }
  } catch (error) {
    if (continuation !== undefined) return { status: "continuation", continuation }
    return { status: "failed", message: errorMessage(request.signal?.aborted === true ? request.signal.reason : error) }
  }
}
