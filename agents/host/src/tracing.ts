import {
  type Attributes,
  type Context,
  context,
  ROOT_CONTEXT,
  type Span,
  SpanStatusCode,
  type TraceFlags,
  trace,
} from '@opentelemetry/api';

/**
 * Spans through `@opentelemetry/api` only. The Strands SDK opens its own spans for the agent, each loop cycle,
 * each model call and each tool call on the same global tracer, parented to the active context; the host opens
 * the invocation span above them and continues the caller's trace from `traceparent`.
 *
 * No OpenTelemetry SDK or exporter is bundled. The image preloads AWS Distro for OpenTelemetry with `--require`
 * (agents/host/Dockerfile, pinned in agents/host/otel), which registers the global tracer provider and exports to
 * AgentCore Observability. Outside the image, as in tests, every span here and in Strands is a no-op.
 */

const TRACER_NAME = 'bosun-agent-host';

export interface ParsedTraceparent {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: TraceFlags;
}

/** W3C `traceparent`, version 00 only. Anything else is ignored rather than trusted. */
export function parseTraceparent(header: string | undefined): ParsedTraceparent | undefined {
  if (header === undefined) return undefined;
  const match = /^00-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})$/.exec(header.trim());
  if (match === null) return undefined;
  const [, traceId, spanId, flags] = match;
  if (traceId === undefined || spanId === undefined || flags === undefined) return undefined;
  if (/^0+$/.test(traceId) || /^0+$/.test(spanId)) return undefined;
  return { traceId, spanId, traceFlags: Number.parseInt(flags, 16) };
}

/** The context to start the invocation span in: the caller's trace when one arrived, else a new root. */
export function parentContext(parent: ParsedTraceparent | undefined): Context {
  if (parent === undefined) return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, { ...parent, isRemote: true });
}

/** Runs `work` inside a span, ending it with the outcome. Attributes carry identifiers only. */
export async function inSpan<Result>(
  name: string,
  parent: Context,
  attributes: Attributes,
  work: (span: Span) => Promise<Result>,
): Promise<Result> {
  const span = trace.getTracer(TRACER_NAME).startSpan(name, { attributes }, parent);
  try {
    const result = await context.with(trace.setSpan(parent, span), () => work(span));
    span.setStatus({ code: SpanStatusCode.OK });
    return result;
  } catch (error) {
    span.setStatus({ code: SpanStatusCode.ERROR, message: error instanceof Error ? error.name : 'error' });
    throw error;
  } finally {
    span.end();
  }
}

/** The `traceparent` to send downstream for the active span, or for the caller's trace. */
export function traceparentOf(span: Span): string | undefined {
  const spanContext = span.spanContext();
  if (!trace.isSpanContextValid(spanContext)) return undefined;
  return `00-${spanContext.traceId}-${spanContext.spanId}-${spanContext.traceFlags.toString(16).padStart(2, '0')}`;
}
