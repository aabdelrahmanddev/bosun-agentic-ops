import {
  type ErrorCode,
  GATEWAY_META_KEY,
  type GatewayErrorBody,
  GatewayErrorBodySchema,
  type GatewayErrorDetails,
  type GatewayLedgerMeta,
  type JsonObject,
  JsonObjectSchema,
  type JsonValue,
  JsonValueSchema,
} from '@bosun/contracts';
import { z } from 'zod';

/**
 * The event and answer shapes of AgentCore Gateway interceptors for an MCP gateway, as verified in
 * `docs/reference/aws-interfaces.md` (2026-12-13). Nothing beyond those fields is relied on. Every input is
 * parsed here, and a shape that does not parse is a denial at the call site.
 */

export const INTERCEPTOR_OUTPUT_VERSION = '1.0';

const JsonRpcIdSchema = z.union([z.string(), z.number()]);

export const JsonRpcRequestSchema = z.object({
  jsonrpc: z.literal('2.0'),
  /** Absent only for a notification, which carries no tool call. */
  id: JsonRpcIdSchema.optional(),
  method: z.string().min(1),
  params: JsonObjectSchema.optional(),
});
export type JsonRpcRequest = z.infer<typeof JsonRpcRequestSchema>;

/** Header values as the gateway passes them. A repeated header arrives as a list, which is refused below. */
const HeadersSchema = z.record(z.string(), z.union([z.string(), z.array(z.string())]));

/** A body arrives as an object; a string form is parsed, so a serialisation choice cannot open a gap. */
const BodySchema = z.preprocess((value) => {
  if (typeof value !== 'string') return value;
  try {
    return JSON.parse(value);
  } catch {
    return value;
  }
}, JsonValueSchema);

export const InterceptorInputSchema = z.object({
  interceptorInputVersion: z.literal('1.0'),
  mcp: z.object({
    rawGatewayRequest: z.object({ body: z.unknown() }).optional(),
    gatewayRequest: z.object({
      path: z.string().optional(),
      httpMethod: z.string().optional(),
      headers: HeadersSchema.optional(),
      body: z.preprocess((value) => {
        if (typeof value !== 'string') return value;
        try {
          return JSON.parse(value);
        } catch {
          return value;
        }
      }, JsonRpcRequestSchema),
    }),
    gatewayResponse: z
      .object({
        statusCode: z.int(),
        headers: HeadersSchema.optional(),
        body: BodySchema.optional(),
      })
      .optional(),
  }),
});
export type InterceptorInput = z.infer<typeof InterceptorInputSchema>;

export interface InterceptorOutput {
  readonly interceptorOutputVersion: typeof INTERCEPTOR_OUTPUT_VERSION;
  readonly mcp: {
    readonly transformedGatewayRequest?: { readonly body: JsonRpcRequest };
    readonly transformedGatewayResponse?: { readonly statusCode: number; readonly body: JsonValue };
  };
}

/**
 * Reads one header case-insensitively. A header sent twice is treated as absent, so that two values can
 * never be read differently by the gateway and by this function.
 */
export function readHeader(
  headers: Readonly<Record<string, string | readonly string[]>> | undefined,
  name: string,
): string | undefined {
  if (headers === undefined) return undefined;
  const wanted = name.toLowerCase();
  const matches = Object.keys(headers).filter((key) => key.toLowerCase() === wanted);
  if (matches.length !== 1) return undefined;
  const [key] = matches;
  const value = key === undefined ? undefined : headers[key];
  if (typeof value === 'string') return value;
  return value !== undefined && value.length === 1 ? value[0] : undefined;
}

/** `tools/call` parameters. */
export const ToolCallParamsSchema = z.object({
  name: z.string().min(1).max(200),
  arguments: JsonObjectSchema.optional(),
});
export type ToolCallParams = z.infer<typeof ToolCallParamsSchema>;

/** Lets the request through, with the body to send on. */
export function forwardRequest(body: JsonRpcRequest): InterceptorOutput {
  return {
    interceptorOutputVersion: INTERCEPTOR_OUTPUT_VERSION,
    mcp: { transformedGatewayRequest: { body } },
  };
}

/** Answers in place of the target (from the request interceptor) or replaces the target's answer. */
export function answer(body: JsonValue, statusCode = 200): InterceptorOutput {
  return {
    interceptorOutputVersion: INTERCEPTOR_OUTPUT_VERSION,
    mcp: { transformedGatewayResponse: { statusCode, body } },
  };
}

export function jsonRpcResult(id: string | number | undefined, result: JsonObject): JsonObject {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

/**
 * The fixed message per code. The caller learns what kind of refusal it met and what to do; never which
 * value failed which check, which is in the log line and the decision record.
 */
const MESSAGES: Partial<Record<ErrorCode, string>> = {
  unauthenticated: 'The call carries no valid run context.',
  forbidden: 'The step may not call this tool.',
  validation: 'The call is not valid for this tool.',
  policy_denied: 'The call was denied.',
  approval_required: 'The call needs an approval.',
  approval_invalid: 'The approval does not cover this call.',
  idempotency_conflict: 'The idempotency key was already used for a different call.',
  reconcile_required: 'An earlier attempt of this write may have landed. It was not repeated.',
  tool_outcome_unknown: 'The outcome of this write is not known. It was not repeated.',
  deadline_exceeded: 'The run is past its deadline.',
  upstream_timeout: 'The call could not be checked in time. Nothing was sent.',
};

export function errorBody(code: ErrorCode, details: GatewayErrorDetails): GatewayErrorBody {
  return GatewayErrorBodySchema.parse({
    error: { code, message: MESSAGES[code] ?? 'The call was refused.', details },
  });
}

/** An MCP tool result that carries a refusal: one text block with the error body as JSON. */
export function errorResult(code: ErrorCode, details: GatewayErrorDetails): JsonObject {
  return { content: [{ type: 'text', text: JSON.stringify(errorBody(code, details)) }], isError: true };
}

/** The result with the ledger's account added under `_meta.bosun`, keeping any other `_meta` of the target. */
export function withLedgerMeta(result: JsonObject, meta: GatewayLedgerMeta): JsonObject {
  const existing = result._meta;
  const base: JsonObject =
    typeof existing === 'object' && existing !== null && !Array.isArray(existing) ? existing : {};
  const ledger: JsonObject = {
    idempotencyKey: meta.idempotencyKey,
    ledgerState: meta.ledgerState,
    replayed: meta.replayed,
    ...(meta.resultRef === undefined ? {} : { resultRef: meta.resultRef }),
  };
  return { ...result, _meta: { ...base, [GATEWAY_META_KEY]: ledger } };
}

/** True when a result is a refusal this interceptor wrote, so the response interceptor leaves it alone. */
export function isOwnAnswer(result: JsonObject): boolean {
  const meta = result._meta;
  if (typeof meta === 'object' && meta !== null && !Array.isArray(meta)) {
    const ledger = meta[GATEWAY_META_KEY];
    if (typeof ledger === 'object' && ledger !== null && !Array.isArray(ledger) && ledger.replayed === true) {
      return true;
    }
  }
  if (result.isError !== true) return false;
  return textOf(result).some((text) => {
    try {
      return GatewayErrorBodySchema.safeParse(JSON.parse(text)).success;
    } catch {
      return false;
    }
  });
}

/** The text blocks of an MCP result. */
export function textOf(result: JsonObject): string[] {
  const content = result.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((block) =>
    typeof block === 'object' &&
    block !== null &&
    !Array.isArray(block) &&
    block.type === 'text' &&
    typeof block.text === 'string'
      ? [block.text]
      : [],
  );
}
