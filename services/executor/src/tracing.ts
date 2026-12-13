import { randomBytes } from 'node:crypto';
import { type Attributes, context, ROOT_CONTEXT, type Span, SpanStatusCode, trace } from '@opentelemetry/api';

/**
 * Spans around model and tool calls, in the run's trace. The run's trace id (32 hex characters, set at
 * admission) is the parent, so the executor's spans, the gateway request and the agent host's spans join
 * the same trace. Without an OpenTelemetry SDK in the function the spans are no-ops, and the `traceparent`
 * sent downstream still carries the run's trace id.
 */

const TRACER = 'bosun-executor';
const TRACE_ID = /^[0-9a-f]{32}$/;

function runContext(traceId: string) {
  if (!TRACE_ID.test(traceId)) return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId,
    spanId: randomBytes(8).toString('hex'),
    traceFlags: 1,
    isRemote: true,
  });
}

export async function inSpan<Result>(
  name: string,
  traceId: string,
  attributes: Attributes,
  work: (span: Span) => Promise<Result>,
): Promise<Result> {
  const parent = runContext(traceId);
  const span = trace.getTracer(TRACER).startSpan(name, { attributes }, parent);
  try {
    return await context.with(trace.setSpan(parent, span), () => work(span));
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}

/** W3C `traceparent` for a call made inside `span`; falls back to the run's trace when no SDK records spans. */
export function traceparentOf(span: Span, traceId: string): string | undefined {
  const spanContext = span.spanContext();
  if (trace.isSpanContextValid(spanContext)) {
    const flags = spanContext.traceFlags.toString(16).padStart(2, '0');
    return `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`;
  }
  if (!TRACE_ID.test(traceId)) return undefined;
  return `00-${traceId}-${randomBytes(8).toString('hex')}-01`;
}
