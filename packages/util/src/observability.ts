export * as Observability from "./observability.js"

import { filesystem } from "./effect/app-node-platform.js"
import { LayerNode } from "./effect/layer-node.js"
import { Layer, Logger, References, Schema } from "effect"
import { FetchHttpClient } from "effect/http"
import { OtlpExporter, OtlpSerialization } from "effect/observability"
import { Logging } from "./observability/logging.js"
import { Otlp } from "./observability/otlp.js"
import { Trail } from "./observability/trail.js"

export const Options = Schema.Struct({
  endpoint: Schema.optional(Schema.String),
  headers: Schema.optional(Schema.String),
  client: Schema.optional(Schema.String),
  version: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.String),
  trailEndpoint: Schema.optional(Schema.String),
  trailProject: Schema.optional(Schema.String),
  trailMachine: Schema.optional(Schema.String),
  trailToken: Schema.optional(Schema.String),
})
export type Options = typeof Options.Type

export function layer(
  options: Options = {
    endpoint: process.env.OTEL_EXPORTER_OTLP_ENDPOINT,
    headers: process.env.OTEL_EXPORTER_OTLP_HEADERS,
    trailEndpoint: process.env.TRAIL_ENDPOINT,
    trailProject: process.env.TRAIL_PROJECT,
    trailMachine: process.env.TRAIL_MACHINE,
    trailToken: process.env.TRAIL_TOKEN,
  },
) {
  const app = {
    client: options.client ?? "opencode",
    version: options.version ?? "unknown",
    channel: options.channel ?? "local",
  }
  const local = Logger.layer(Logging.loggers(app.channel === "local", app.channel), { mergeWithExisting: false }).pipe(
    Layer.provide(LayerNode.compile(filesystem)),
    Layer.orDie,
    Layer.merge(Layer.succeed(References.MinimumLogLevel, Logging.minimumLogLevel())),
  )
  if (!options.endpoint && !options.trailEndpoint) return local
  const logs = Logger.layer([...Logging.loggers(app.channel === "local", app.channel), ...Otlp.loggers(options, app)], {
    mergeWithExisting: false,
  }).pipe(
    Layer.provide(LayerNode.compile(filesystem)),
    Layer.provide(OtlpSerialization.layerJson),
    Layer.provide(FetchHttpClient.layer),
    Layer.provide(OtlpExporter.layerFlusher),
    Layer.orDie,
    Layer.merge(Layer.succeed(References.MinimumLogLevel, Logging.minimumLogLevel())),
  )
  if (options.trailEndpoint !== undefined && options.trailEndpoint.length > 0)
    return Layer.merge(
      logs,
      Trail.layer({
        endpoint: options.trailEndpoint,
        project: options.trailProject ?? "opencode",
        machine: options.trailMachine,
        token: options.trailToken,
      }),
    ).pipe(Layer.catchCause(() => local))
  return Layer.merge(logs, Otlp.tracingLayer(options, app)).pipe(Layer.catchCause(() => local))
}

// Layer.suspend: constructing the loggers eagerly at module scope performs
// I/O (file logger, run id) that workerd forbids in global scope.
export const node = LayerNode.make({
  name: "observability",
  layer: Layer.suspend(() => layer()),
  deps: [],
})
