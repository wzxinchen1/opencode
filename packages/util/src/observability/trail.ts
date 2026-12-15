import { Cause, Effect, Exit, Layer, Logger, Option, References, Tracer } from 'effect'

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

export interface LogError {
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
  readonly status: 'ok' | 'error' | 'running'
  readonly sessionID: string | null
  readonly traceProjectId: string | null
  readonly projectId: string | null
  readonly machine: string | null
  readonly error: SpanError | null
  readonly attrs: Record<string, unknown>
}

export interface LogInput {
  readonly traceId: string
  readonly spanId: string | null
  readonly ts: number
  readonly level: string
  readonly project: string
  readonly traceProjectId: string
  readonly sessionID: string | null
  readonly machine: string
  readonly message: string
  readonly meta: Record<string, unknown> | null
  readonly error: LogError | null
}

const FLUSH_INTERVAL_MS = 1000
const MAX_BATCH = 100
const MAX_BATCH_SPANS = 500
const MAX_BATCH_LOGS = 1000
const MAX_QUEUED_SPANS = 20000
const MAX_QUEUED_LOGS = 20000
const MAX_ATTEMPTS = 10
const RETRY_BASE_MS = 1000
const RETRY_MAX_MS = 30000
const REQUEST_TIMEOUT_MS = 120000
const SHUTDOWN_TIMEOUT_MS = 5000

interface State {
  readonly endpoint: string
  readonly project: string
  readonly machine: string
  readonly token?: string
  readonly systemTraceId: string
  readonly spans: SpanInput[]
  readonly logs: LogInput[]
  readonly traceIds: Map<string, string>
  readonly spanIds: Map<string, string>
  timer?: ReturnType<typeof setInterval>
  flushPromise?: Promise<void>
  attempt: number
  nextAttemptAt: number
}

const report = (message: string, error?: unknown) => {
  process.stderr.write(`trail: ${message}${error === undefined ? '' : `: ${String(error)}`}\n`)
}

const spanId = (value: string, length: number, cache: Map<string, string>) => {
  if (value.length === length && /^[a-f0-9]+$/.test(value)) return value
  const cached = cache.get(value)
  if (cached !== undefined) return cached
  const generated = globalThis.crypto.randomUUID().replaceAll('-', '').slice(0, length)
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
  for (const key of ['session.id', 'sessionID', 'session_id']) {
    const value = attributes.get(key)
    if (typeof value === 'string') return value
  }
  return null
}

const toLogSessionID = (annotations: Record<string, unknown>, span: Tracer.AnySpan | undefined) => {
  for (const key of ['session.id', 'sessionID', 'session_id']) {
    const value = annotations[key]
    if (typeof value === 'string') return value
  }
  if (span !== undefined && span._tag === 'Span') return toSessionID(span.attributes)
  return null
}

const toTraceProjectId = (target: State, span: Tracer.AnySpan | undefined) => {
  let current = span
  while (current !== undefined && current._tag === 'Span') {
    const traceProjectId = current.attributes.get('trail.traceProjectId')
    if (typeof traceProjectId === 'string' && traceProjectId.length > 0) return traceProjectId
    current = Option.getOrUndefined(current.parent)
  }
  return target.project
}

const toSpanError = (error: unknown): SpanError => {
  if (error instanceof Error) {
    return {
      name: error.name.slice(0, 200),
      message: error.message.slice(0, 4000),
      stack: error.stack === undefined ? null : error.stack.slice(0, 20000),
    }
  }
  return { name: 'Error', message: String(error).slice(0, 4000), stack: null }
}

const toLogError = (cause: Cause.Cause<unknown>): LogError | null => {
  const [error] = Cause.prettyErrors(cause)
  if (error === undefined) return null
  return {
    name: error.name.slice(0, 200),
    message: error.message.slice(0, 4000),
    stack: error.stack === undefined ? null : error.stack.slice(0, 20000),
  }
}

const toLogMessage = (message: unknown, level: string) => {
  const items = Array.isArray(message) ? message : [message]
  const text = items.map((item) => (typeof item === 'string' ? item : JSON.stringify(jsonSafe(item) ?? null))).join(' ')
  return text.length === 0 ? level : text.slice(0, 4000)
}

const toLog = (target: State, entry: Logger.Options<unknown>): LogInput => {
  const annotations = entry.fiber.getRef(References.CurrentLogAnnotations)
  const span = entry.fiber.cache.span
  const level = entry.logLevel.toLowerCase()
  return {
    traceId: span === undefined ? target.systemTraceId : spanId(span.traceId, 32, target.traceIds),
    spanId: span === undefined ? null : spanId(span.spanId, 16, target.spanIds),
    ts: entry.date.getTime(),
    level,
    project: target.project,
    traceProjectId: toTraceProjectId(target, span),
    sessionID: toLogSessionID(annotations, span),
    machine: target.machine,
    message: toLogMessage(entry.message, level),
    meta: Object.keys(annotations).length === 0 ? null : (jsonSafe(annotations) as Record<string, unknown>),
    error: toLogError(entry.cause),
  }
}

const trimSpans = (target: State) => {
  if (target.spans.length <= MAX_QUEUED_SPANS) return
  const dropped = target.spans.splice(0, target.spans.length - MAX_QUEUED_SPANS / 2)
  report(`dropped ${dropped.length} spans: queue exceeded ${MAX_QUEUED_SPANS}`)
}

const trimLogs = (target: State) => {
  if (target.logs.length <= MAX_QUEUED_LOGS) return
  const dropped = target.logs.splice(0, target.logs.length - MAX_QUEUED_LOGS / 2)
  report(`dropped ${dropped.length} logs: queue exceeded ${MAX_QUEUED_LOGS}`)
}

const ensureTimer = (target: State) => {
  if (target.timer !== undefined) return
  target.timer = setInterval(() => void flush(target), FLUSH_INTERVAL_MS)
  target.timer.unref?.()
}

const enqueue = (target: State) => {
  if (target.spans.length + target.logs.length >= MAX_BATCH) {
    void flush(target)
    return
  }
  ensureTimer(target)
}

const send = async (target: State, spans: SpanInput[], logs: LogInput[]) => {
  const response = await fetch(`${target.endpoint.replace(/\/$/, '')}/api/ingest`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      ...(target.token === undefined ? {} : { authorization: `Bearer ${target.token}` }),
    },
    body: JSON.stringify({ spans, logs }),
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  })
  if (response.ok) return
  const error = new Error(`trail ingest returned HTTP ${response.status}`) as Error & { status?: number }
  error.status = response.status
  throw error
}

const retryable = (error: unknown) => {
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined
  if (typeof status !== 'number') return true
  return status >= 500 || status === 408 || status === 429
}

const flush = async (target: State) => {
  if (target.spans.length === 0 && target.logs.length === 0) return
  if (target.flushPromise !== undefined) return target.flushPromise
  if (Date.now() < target.nextAttemptAt) return
  const spans = target.spans.slice(0, MAX_BATCH_SPANS)
  const logs = target.logs.slice(0, MAX_BATCH_LOGS)
  target.spans.splice(0, spans.length)
  target.logs.splice(0, logs.length)
  target.flushPromise = send(target, spans, logs)
    .then(() => {
      target.attempt = 0
      target.nextAttemptAt = 0
    })
    .catch((error) => {
      if (retryable(error) && target.attempt < MAX_ATTEMPTS) {
        target.spans.unshift(...spans)
        target.logs.unshift(...logs)
        trimSpans(target)
        trimLogs(target)
        target.attempt += 1
        target.nextAttemptAt =
          Date.now() + Math.min(RETRY_MAX_MS, RETRY_BASE_MS * 2 ** Math.min(target.attempt - 1, 10))
        report(`ingest failed, retrying (attempt ${target.attempt}/${MAX_ATTEMPTS})`, error)
        return
      }
      report(`dropping ${spans.length} spans and ${logs.length} logs after ${target.attempt} attempts`, error)
      target.attempt = 0
      target.nextAttemptAt = 0
    })
    .finally(() => {
      target.flushPromise = undefined
    })
  return target.flushPromise
}

const shutdown = async (target: State) => {
  if (target.timer !== undefined) {
    clearInterval(target.timer)
    target.timer = undefined
  }
  const deadline = Date.now() + SHUTDOWN_TIMEOUT_MS
  while ((target.spans.length > 0 || target.logs.length > 0) && Date.now() < deadline) {
    target.nextAttemptAt = 0
    await flush(target)
    if (target.spans.length === 0 && target.logs.length === 0) return
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  if (target.spans.length > 0 || target.logs.length > 0)
    report(`dropping ${target.spans.length} spans and ${target.logs.length} logs on shutdown`)
}

const exportSpan = (target: State, span: Tracer.NativeSpan, endTime: bigint, exit: Exit.Exit<unknown, unknown>) => {
  const status = span.status
  const parent = Option.getOrNull(span.parent)
  target.spans.push({
    traceId: spanId(span.traceId, 32, target.traceIds),
    spanId: spanId(span.spanId, 16, target.spanIds),
    parentSpanId: parent === null ? null : spanId(parent.spanId, 16, target.spanIds),
    name: span.name.slice(0, 200),
    startMs: status._tag === 'Ended' ? Number(status.startTime / 1_000_000n) : Date.now(),
    endMs: Number(endTime / 1_000_000n),
    status: Exit.isSuccess(exit) ? 'ok' : 'error',
    sessionID: toSessionID(span.attributes),
    traceProjectId: toTraceProjectId(target, span),
    projectId: target.project,
    machine: target.machine,
    error: Exit.isSuccess(exit) ? null : toSpanError(Cause.squash(exit.cause)),
    attrs: toAttributes(span.attributes),
  })
  trimSpans(target)
  enqueue(target)
}

const makeTracer = (target: State) =>
  Tracer.make({
    span(options) {
      const native = new Tracer.NativeSpan(options)
      let ended = false
      return {
        _tag: 'Span',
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
          exportSpan(target, native, endTime, exit)
        },
        attribute: (key, value) => native.attribute(key, value),
        event: (name, time, attributes) => native.event(name, time, attributes),
        addLinks: (links) => native.addLinks(links),
      }
    },
  })

const makeLogger = (target: State) =>
  Logger.make((entry) => {
    target.logs.push(toLog(target, entry))
    trimLogs(target)
    enqueue(target)
  })

export function make(options: Options) {
  if (options.endpoint === undefined || options.endpoint.length === 0) return undefined
  const target: State = {
    endpoint: options.endpoint,
    project: options.project ?? 'opencode',
    systemTraceId: globalThis.crypto.randomUUID().replaceAll('-', ''),
    machine: options.machine ?? 'unknown',
    ...(options.token === undefined ? {} : { token: options.token }),
    spans: [],
    logs: [],
    traceIds: new Map(),
    spanIds: new Map(),
    attempt: 0,
    nextAttemptAt: 0,
  }
  return {
    layer: Layer.effect(
      Tracer.Tracer,
      Effect.acquireRelease(
        Effect.sync(() => {
          ensureTimer(target)
          return makeTracer(target)
        }),
        () => Effect.promise(() => shutdown(target)),
      ),
    ),
    logger: makeLogger(target),
  }
}

export * as Trail from './trail.js'
