import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders } from 'node:http';
import { trace } from '@opentelemetry/api';

/**
 * The trace id of a request, for every log line and for the error body. Taken from the active OpenTelemetry span
 * when one exists, else from the W3C `traceparent` or the X-Ray header the load balancer adds, else made up.
 */
export function traceIdOf(headers: IncomingHttpHeaders): string {
  const span = trace.getActiveSpan()?.spanContext();
  if (span !== undefined && /^[0-9a-f]{32}$/.test(span.traceId) && !/^0+$/.test(span.traceId))
    return span.traceId;
  const parent = single(headers.traceparent);
  const fromParent = parent === undefined ? undefined : /^[0-9a-f]{2}-([0-9a-f]{32})-/.exec(parent)?.[1];
  if (fromParent !== undefined) return fromParent;
  const amzn = single(headers['x-amzn-trace-id']);
  const fromAmzn = amzn === undefined ? undefined : /Root=1-([0-9a-f]{8})-([0-9a-f]{24})/.exec(amzn);
  if (fromAmzn?.[1] !== undefined && fromAmzn[2] !== undefined) return `${fromAmzn[1]}${fromAmzn[2]}`;
  return randomBytes(16).toString('hex');
}

function single(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}
