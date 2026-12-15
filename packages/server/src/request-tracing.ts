export { withoutParentSpan } from '@opencode/util/observability/tracing'

import { MACHINE_FILE_TICKET_QUERY } from '@opencode/protocol/groups/machine'
import { Effect } from 'effect'
import { HttpMiddleware, HttpServerRequest, UrlParams } from 'effect/http'
import { AUTH_TOKEN_QUERY } from './middleware/authorization'

/**
 * Carries the trail trace-project attribution of an upstream trail caller (x-trail-trace-project) onto the request
 * span, so spans exported for this request inherit the caller's trace project.
 */
export const trailContext = HttpMiddleware.make((app) =>
  Effect.gen(function* () {
    const request = yield* HttpServerRequest.HttpServerRequest
    const traceProjectId = request.headers['x-trail-trace-project']
    if (traceProjectId === undefined || traceProjectId.length === 0) return yield* app
    yield* Effect.annotateCurrentSpan({ 'trail.traceProjectId': traceProjectId })
    return yield* app
  }),
)

/**
 * Query parameters redacted wherever Effect logs or traces a request's URL: its defaults, plus the credentials this
 * server takes in a URL (Basic credentials for links that cannot set a header, and connect and file tickets).
 */
export const REDACTED_URL_PARAMS = [
  ...UrlParams.CurrentRedactedNames.defaultValue(),
  AUTH_TOKEN_QUERY,
  MACHINE_FILE_TICKET_QUERY,
]
