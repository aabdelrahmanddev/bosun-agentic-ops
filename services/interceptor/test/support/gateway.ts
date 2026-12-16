import { type JsonObject, JsonObjectSchema } from '@bosun/contracts';
import { runIntercepted } from '../../src/invoke.ts';
import { interceptRequest, requestFailure } from '../../src/request.ts';
import { interceptResponse, responseFailure } from '../../src/response.ts';
import type { InterceptorOutput } from '../../src/wire.ts';
import type { Harness } from './fixtures.ts';
import { responseEvent } from './fixtures.ts';

/**
 * A stand-in for AgentCore Gateway around the two interceptors: the request interceptor runs first; if it
 * answers, that is the answer and the target is not called; otherwise the target gets the transformed
 * request, and the response interceptor sees what came back.
 */

export interface TargetAnswer {
  /** The HTTP status the gateway reports for the exchange. */
  readonly status: number;
  /** A JSON-RPC body; built from `result` when absent. */
  readonly body?: JsonObject;
  readonly result?: JsonObject;
}

export type Target = (name: string, args: JsonObject) => TargetAnswer;

export interface GatewayCall {
  readonly body: JsonObject;
  readonly statusCode: number;
  /** True when the target was called. */
  readonly dispatched: boolean;
  /** The arguments the target received. */
  readonly sentArguments?: JsonObject;
}

function bodyOf(output: InterceptorOutput): JsonObject | undefined {
  const body = output.mcp.transformedGatewayResponse?.body;
  return JsonObjectSchema.safeParse(body).data;
}

export async function viaGateway(
  h: Harness,
  event: JsonObject,
  target: Target,
  options: { readonly responseSeesOriginalRequest?: boolean } = {},
): Promise<GatewayCall> {
  const requestOutput = await runIntercepted(
    event,
    undefined,
    () => h.deps,
    interceptRequest,
    requestFailure,
  );
  const shortCircuit = requestOutput.mcp.transformedGatewayResponse;
  if (shortCircuit !== undefined) {
    return { body: bodyOf(requestOutput) ?? {}, statusCode: shortCircuit.statusCode, dispatched: false };
  }
  const forwarded = requestOutput.mcp.transformedGatewayRequest?.body;
  if (forwarded === undefined) throw new Error('the request interceptor neither answered nor forwarded');
  // As JSON, the way the gateway would send it on.
  const forwardedJson = JsonObjectSchema.parse(JSON.parse(JSON.stringify(forwarded)));
  const params = JsonObjectSchema.parse(forwardedJson.params);
  const name = String(params.name);
  const sentArguments = JsonObjectSchema.parse(params.arguments ?? {});
  const answer = target(name, sentArguments);
  const responseBody: JsonObject = answer.body ?? {
    jsonrpc: '2.0',
    id: forwarded.id ?? null,
    result: answer.result ?? {},
  };

  // Whether the gateway shows the response interceptor the original or the transformed request is not
  // documented; both must give the same ledger key and action hash.
  const mcp = JsonObjectSchema.parse(event.mcp);
  const gatewayRequest = JsonObjectSchema.parse(mcp.gatewayRequest);
  const seen =
    options.responseSeesOriginalRequest === true
      ? event
      : { ...event, mcp: { ...mcp, gatewayRequest: { ...gatewayRequest, body: forwardedJson } } };
  const responseOutput = await runIntercepted(
    responseEvent(seen, answer.status, responseBody),
    undefined,
    () => h.deps,
    interceptResponse,
    responseFailure,
  );
  const final = responseOutput.mcp.transformedGatewayResponse;
  return {
    body: bodyOf(responseOutput) ?? {},
    statusCode: final?.statusCode ?? 0,
    dispatched: true,
    sentArguments,
  };
}

/** The MCP result inside a JSON-RPC body. */
export function resultOf(call: GatewayCall): JsonObject {
  return JsonObjectSchema.parse(call.body.result);
}

/** The error body of a refusal, parsed from its one text block. */
export function errorOf(call: GatewayCall): { code: string; reason: string; details: JsonObject } {
  const result = resultOf(call);
  const content = result.content;
  if (!Array.isArray(content)) throw new Error('no content');
  const [first] = content;
  const block = JsonObjectSchema.parse(first);
  const body = JsonObjectSchema.parse(JSON.parse(String(block.text)));
  const error = JsonObjectSchema.parse(body.error);
  const details = JsonObjectSchema.parse(error.details);
  return { code: String(error.code), reason: String(details.reason), details };
}

/** `_meta.bosun` of a result, when present. */
export function ledgerMetaOf(call: GatewayCall): JsonObject | undefined {
  const meta = JsonObjectSchema.safeParse(resultOf(call)._meta).data;
  return meta === undefined ? undefined : JsonObjectSchema.safeParse(meta.bosun).data;
}

/** A text result as a target answers. */
export function textResult(value: JsonObject, isError = false): JsonObject {
  return { content: [{ type: 'text', text: JSON.stringify(value) }], structuredContent: value, isError };
}
