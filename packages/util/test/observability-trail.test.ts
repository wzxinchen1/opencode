import { expect, test } from "bun:test"
import { Effect } from "effect"
import { Trail } from "../src/observability/trail.js"

test("exports the Effect span tree to the trail ingest endpoint", async () => {
  const bodies: Array<{ spans?: Array<Record<string, unknown>> }> = []
  const paths: string[] = []
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    async fetch(request) {
      paths.push(new URL(request.url).pathname)
      bodies.push(await request.json())
      return Response.json({})
    },
  })

  try {
    const tracing = Trail.layer({ endpoint: server.url.origin, project: "opencode", machine: "test" })
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* Effect.annotateCurrentSpan("session.id", "ses_trail")
        yield* Effect.succeed(1).pipe(Effect.withSpan("child"))
        yield* Effect.fail(new Error("boom")).pipe(Effect.withSpan("failed"), Effect.exit)
      }).pipe(Effect.withSpan("parent"), Effect.provide(tracing), Effect.scoped),
    )

    expect(paths).toEqual(["/api/ingest"])
    const spans = bodies.flatMap((body) => body.spans ?? [])
    const parent = spans.find((span) => span.name === "parent")
    const child = spans.find((span) => span.name === "child")
    const failed = spans.find((span) => span.name === "failed")

    expect(parent).toMatchObject({
      projectId: "opencode",
      machine: "test",
      traceProjectId: "opencode",
      status: "ok",
      sessionID: "ses_trail",
    })
    expect(parent?.traceId).toMatch(/^[a-f0-9]{32}$/)
    expect(parent?.spanId).toMatch(/^[a-f0-9]{16}$/)
    expect(child?.parentSpanId).toBe(parent?.spanId)
    expect(failed).toMatchObject({ status: "error", error: { message: "boom" } })
    expect(new Set(spans.map((span) => span.traceId)).size).toBe(1)
  } finally {
    server.stop(true)
  }
})
