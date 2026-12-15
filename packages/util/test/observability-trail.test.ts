import { expect, test } from 'bun:test'
import { Effect, Logger } from 'effect'
import { Observability } from '../src/observability.js'
import { Trail } from '../src/observability/trail.js'

test('exports the Effect span tree and logs to the trail ingest endpoint', async () => {
  const bodies: Array<{
    spans?: Array<Record<string, unknown>>
    logs?: Array<Record<string, unknown>>
  }> = []
  const paths: string[] = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      paths.push(new URL(request.url).pathname)
      bodies.push(await request.json())
      return Response.json({})
    },
  })

  try {
    const trail = Trail.make({ endpoint: server.url.origin, project: 'opencode', machine: 'test' })
    if (trail === undefined) throw new Error('trail instance was not created')

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.logInfo('boot')
        yield* Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan('session.id', 'ses_trail')
          yield* Effect.logInfo('hello', { answer: 42 }).pipe(Effect.annotateLogs({ phase: 'start' }))
          yield* Effect.succeed(1).pipe(Effect.withSpan('child'))
          yield* Effect.fail(new Error('boom')).pipe(Effect.withSpan('failed'), Effect.exit)
        }).pipe(Effect.withSpan('parent'))
      }).pipe(Effect.provide(trail.layer), Effect.provide(Logger.layer([trail.logger])), Effect.scoped),
    )

    expect(paths).toEqual(['/api/ingest'])
    const spans = bodies.flatMap((body) => body.spans ?? [])
    const logs = bodies.flatMap((body) => body.logs ?? [])
    const parent = spans.find((span) => span.name === 'parent')
    const child = spans.find((span) => span.name === 'child')
    const failed = spans.find((span) => span.name === 'failed')

    expect(parent).toMatchObject({
      projectId: 'opencode',
      machine: 'test',
      traceProjectId: 'opencode',
      status: 'ok',
      sessionID: 'ses_trail',
    })
    expect(parent?.traceId).toMatch(/^[a-f0-9]{32}$/)
    expect(parent?.spanId).toMatch(/^[a-f0-9]{16}$/)
    expect(child?.parentSpanId).toBe(parent?.spanId)
    expect(failed).toMatchObject({ status: 'error', error: { message: 'boom' } })
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1)

    const boot = logs.find((log) => log.message === 'boot')
    const hello = logs.find((log) => typeof log.message === 'string' && log.message.startsWith('hello'))
    expect(boot).toMatchObject({
      traceId: expect.stringMatching(/^[a-f0-9]{32}$/),
      spanId: null,
      level: 'info',
      project: 'opencode',
      traceProjectId: 'opencode',
      machine: 'test',
      sessionID: null,
      meta: null,
      error: null,
    })
    expect(boot?.traceId).not.toBe('00000000000000000000000000000000')
    expect(hello).toMatchObject({
      traceId: parent?.traceId,
      spanId: parent?.spanId,
      level: 'info',
      project: 'opencode',
      traceProjectId: 'opencode',
      machine: 'test',
      sessionID: 'ses_trail',
    })
    expect(typeof hello?.ts).toBe('number')
    expect(hello?.meta).toMatchObject({ phase: 'start' })
  } finally {
    server.stop(true)
  }
})

test('spans and logs inherit the trail trace project annotated on their ancestor', async () => {
  const bodies: Array<{ spans?: Array<Record<string, unknown>>; logs?: Array<Record<string, unknown>> }> = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      bodies.push(await request.json())
      return Response.json({})
    },
  })

  try {
    const trail = Trail.make({ endpoint: server.url.origin, project: 'opencode', machine: 'test' })
    if (trail === undefined) throw new Error('trail instance was not created')

    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.gen(function* () {
          yield* Effect.annotateCurrentSpan({ 'trail.traceProjectId': 'opencode-webui' })
          yield* Effect.logInfo('inherited')
          yield* Effect.succeed(1).pipe(Effect.withSpan('child'))
        }).pipe(Effect.withSpan('root'))
      }).pipe(Effect.provide(trail.layer), Effect.provide(Logger.layer([trail.logger])), Effect.scoped),
    )

    const spans = bodies.flatMap((body) => body.spans ?? [])
    const logs = bodies.flatMap((body) => body.logs ?? [])
    expect(spans.find((span) => span.name === 'root')?.traceProjectId).toBe('opencode-webui')
    expect(spans.find((span) => span.name === 'child')?.traceProjectId).toBe('opencode-webui')
    expect(logs.find((log) => log.message === 'inherited')?.traceProjectId).toBe('opencode-webui')
  } finally {
    server.stop(true)
  }
})

test('Observability.layer installs the trail logger next to the OTLP loggers', async () => {
  const bodies: Array<{ logs?: Array<Record<string, unknown>> }> = []
  const server = Bun.serve({
    hostname: '127.0.0.1',
    port: 0,
    async fetch(request) {
      bodies.push(await request.json())
      return Response.json({})
    },
  })

  try {
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.logInfo('installed')
      }).pipe(
        Effect.provide(
          Observability.layer({
            client: 'test',
            version: 'test',
            channel: 'local',
            trailEndpoint: server.url.origin,
            trailProject: 'opencode',
            trailMachine: 'test',
          }),
        ),
        Effect.scoped,
      ),
    )

    const logs = bodies.flatMap((body) => body.logs ?? [])
    const installed = logs.find((log) => log.message === 'installed')
    expect(installed).toMatchObject({
      level: 'info',
      project: 'opencode',
      machine: 'test',
      traceId: expect.stringMatching(/^[a-f0-9]{32}$/),
      spanId: null,
    })
    expect(installed?.traceId).not.toBe('00000000000000000000000000000000')
  } finally {
    server.stop(true)
  }
})
