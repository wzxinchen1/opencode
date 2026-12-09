import { Cause, Effect, Exit, Layer, Option, Tracer } from "effect"

export interface Options {
  readonly endpoint?: string
  readonly project?: string
  readonly machine?: string
  readonly token?: string
}

export interface SpanError {
  readonly name: string
  readonly message: string
  readonly stack: string | null
}

export interface SpanInput {
  readonly traceId: string
  readonly spanId: string
  readonly parentSpanId: string | null
  readonly name: string
  readonly startMs: number
  readonly endMs: number | null
  readonly status: "ok" | "error" | "running"
  readonly sessionID: string | null
  readonly traceProjectId: string | null
  readonly projectId: string | null
  readonly machine: string | null
  readonly error: SpanError | null
  readonly attrs: Record<string, unknown>
}

const FLUSH_INTERVAL_MS = 1000
const MAX_BATCH = 100
const MAX_QUEUED_ITEMS = 20000
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 30000
const REQUEST_TIMEOUT_MS = 120000
const SHUTDOWN_TIMEOUT_MS = 5000

interface State {
  readonly endpoint: string
  readonly project: string
  readonly machine: string
  readonly token?: string
  readonly spans: SpanInput[]
  readonly traceIds: Map<string, string>
  readonly spanIds: Map<string, string>
  timer?: ReturnType<typeof setInterval>
  flushPromise?: Promise<void>
  attempt: number
  nextAttemptAt: number
}

let state: State | undefined

const spanId = (value: string, length: number, cache: Map<string, string>) => {
  if (value.length === length && /^[a-f0-9]+$/.test(value)) return value
  const cached = cache.get(value)
  if (cached !== undefined) return cached
  const generated = globalThis.crypto.randomUUID().replaceAll("-", "").slice(0, length)
  cache.set(value, generated)
  return generated
}

const jsonSafe = (value: unknown): unknown => {
  if (value === undefined) return undefined
  try {
    const text = JSON.stringify(value)
    return text === undefined ? undefined : JSON.parse(text)
  } catch {
    return String(value)
  }
}

const toAttributes = (attributes: ReadonlyMap<string, unknown>) => {
  const result: Record<string, unknown> = {}
  for (const [key, value] of attributes) {
    const safe = jsonSafe(value)
    if (safe !== undefined) result[key] = safe
  }
  return result
}

const toSessionID = (attributes: ReadonlyMap<string, unknown>) => {
  for (const key of ["session.id", "sessionID", "session_id"]) {
    const value = attributes.get(key)
    if (typeof value === "string") return value
  }
  return null
}

const toSpanError = (error: unknown): SpanError => {
  if (error instanceof Error) {
    return {
      name: error.name.slice(0, 200),
      message: error.message.slice(0, 4000),
      stack: error.stack === undefined ? null : error.stack.slice(0, 20000),
    }
  }
  return { name: "Error", message: String(error).slice(0, 4000), stack: null }
}

const trim = (target: State) => {
  while (target.spans.length > MAX_QUEUED_ITEMS) target.spans.shift()
}

const ensureTimer = (target: State) => {
  if (target.timer !== undefined) return
  target.timer = setInterval(() => void flush(), FLUSH_INTERVAL_MS)
  target.timer.unref?.()
}

const enqueue = (span: SpanInput) => {
  const target = state
  if (target === undefined) return
  target.spans.push(span)
  trim(target)
  if (target.spans.length >= MAX_BATCH) {
    void flush()
    return
  }
  ensureTimer(target)
}

const send = async (target: State, payload: SpanInput[]) => {
  const response = await fetch(`${target.endpoint.replace(/\/$/, "")}/api/ingest`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(target.token === undefined ? {} : { authorization: `Bearer ${target.token}` }),
    },
    body: JSON.stringify({ spans: payload, logs: [] }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (response.ok) return
  const error = new Error(`trail ingest returned HTTP ${response.status}`) as Error & { status?: number }
  error.status = response.status
  throw error
}

const retryable = (error: unknown) => {
  const status = typeof error === "object" && error !== null && "status" in error ? error.status : undefined
  if (typeof status !== "number") return true
  return status >= 500 || status === 408 || status === 429
}

const flush = async () => {
  const target = state
  if (target === undefined || target.spans.length === 0) return
  if (target.flushPromise !== undefined) return target.flushPromise
  if (Date.now() < target.nextAttemptAt) return
  const payload = target.spans.splice(0)
  target.flushPromise = send(target, payload)
    .then(() => {
      target.attempt = 0
      target.nextAttemptAt = 0
    })
    .catch((error) => {
      if (retryable(error)) {
        target.spans.unshift(...payload)
        trim(target)
        target.attempt += 1
        target.nextAttemptAt =
          Date.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(target.attempt - 1, 10))
      }
    })
    .finally(() => {
      target.flushPromise = undefined
    })
  return target.flushPromise
}

const shutdown = async () => {
  const target = state
  if (target === undefined) return
  if (target.timer !== undefined) {
    clearInterval(target.timer)
    target.timer = undefined
  }
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS
  while (target.spans.length > 0 && Date.now() < deadline) {
    target.nextAttemptAt = 0
    await flush()
    if (target.spans.length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
}

const exportSpan = (span: Tracer.NativeSpan, endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
  const target = state
  if (target === undefined) return
  const status = span.status
  const parent = Option.getOrNull(span.parent)
  enqueue({
    traceId: spanId(span.traceId, 32, target.traceIds),
    spanId: spanId(span.spanId, 16, target.spanIds),
    parentSpanId: parent === null ? null : spanId(parent.spanId, 16, target.spanIds),
    name: span.name.slice(0, 200),
    startMs: status._tag === "Ended" ? Number(status.startTime / 1_000_000n) : Date.now(),
    endMs: Number(endTime / 1_000_000n),
    status: Exit.isSuccess(exit) ? "ok" : "error",
    sessionID: toSessionID(span.attributes),
    traceProjectId: target.project,
    projectId: target.project,
    machine: target.machine,
    error: Exit.isSuccess(exit) ? null : toSpanError(Cause.squash(exit.cause)),
    attrs: toAttributes(span.attributes),
  })
}

const makeTracer = () =>
  Tracer.make({
    span(options) {
      const native = new Tracer.NativeSpan(options)
      let ended = false
      return {
        _tag: "Span",
        name: native.name,
        spanId: native.spanId,
        traceId: native.traceId,
        parent: native.parent,
        annotations: native.annotations,
        get status() {
          return native.status
        },
        attributes: native.attributes,
        links: native.links,
        sampled: native.sampled,
        kind: native.kind,
        end(endTime, exit) {
          if (ended) return
          ended = true
          native.end(endTime, exit)
          exportSpan(native, endTime, exit)
        },
        attribute: (key, value) => native.attribute(key, value),
        event: (name, time, attributes) => native.event(name, time, attributes),
        addLinks: (links) => native.addLinks(links),
      }
    },
  })

const nativeLayer = Layer.effect(
  Tracer.Tracer,
  Effect.succeed(Tracer.make({ span: (spanOptions) => new Tracer.NativeSpan(spanOptions) })),
)

export function layer(options: Options) {
  if (options.endpoint === undefined || options.endpoint.length === 0) return nativeLayer
  const target: State = {
    endpoint: options.endpoint,
    project: options.project ?? "opencode",
    machine: options.machine ?? "unknown",
    ...(options.token === undefined ? {} : { token: options.token }),
    spans: [],
    traceIds: new Map(),
    spanIds: new Map(),
    attempt: 0,
    nextAttemptAt: 0,
  }
  state = target
  ensureTimer(target)
  return Layer.effect(
    Tracer.Tracer,
    Effect.acquireRelease(Effect.succeed(makeTracer()), () =>
      Effect.promise(async () => {
        await shutdown()
        if (state === target) state = undefined
      }),
    ),
  )
}

export * as Trail from "./trail.js"
