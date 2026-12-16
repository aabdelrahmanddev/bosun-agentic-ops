import { z } from 'zod';
import { PlatformError } from './errors.ts';
import {
  ConnectionIdSchema,
  EnvironmentSchema,
  IdempotencyKeySchema,
  McpToolNameSchema,
  TenantIdSchema,
} from './ids.ts';
import { JsonObjectSchema, type JsonValue } from './primitives.ts';

/**
 * The canonical action: exactly what an approval binds to and what the ledger records for a write
 * (§6.9, TD-15). Two calls are the same action only if every field is equal, so an approval for one input
 * cannot be spent on another, in another environment, or against another connection.
 *
 * The action hash is `SHA-256(canonicalAction(action))` in lower-case hex. The hash function lives in
 * `libs/core`; the bytes it hashes are fixed here. Changing this shape or `canonicalJson` is a security
 * change: it invalidates every outstanding approval.
 */
export const ActionSchema = z.strictObject({
  tenantId: TenantIdSchema,
  environment: EnvironmentSchema,
  /** The tool as the gateway names it. */
  tool: McpToolNameSchema,
  /**
   * The arguments of the call as the target receives them, that is with the tool's key argument already
   * set to `idempotencyKey`. The interceptor hashes the arguments after it has set that argument.
   */
  input: JsonObjectSchema,
  idempotencyKey: IdempotencyKeySchema,
  /** The connection the tool's target resolves to. */
  connectionId: ConnectionIdSchema,
});
export type Action = z.infer<typeof ActionSchema>;

/** Version prefix of the hashed bytes, so that the rule can change without old and new hashes colliding. */
export const ACTION_CANONICAL_VERSION = 'bosun.action.v1';

/**
 * Canonical JSON: the one serialisation used wherever JSON is hashed or signed.
 *
 * - Object keys are sorted by UTF-16 code unit, at every depth. Array order is kept.
 * - No whitespace.
 * - Strings and numbers are written as `JSON.stringify` writes them. `-0` is written as `0`.
 * - A number must be finite. Amounts are integers in minor units, so no decimal ever needs rounding.
 * - A property whose value is `undefined` is left out, as `JSON.stringify` does.
 */
export function canonicalJson(value: JsonValue): string {
  if (value === null || typeof value === 'boolean' || typeof value === 'string') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new PlatformError('validation', 'Canonical JSON cannot contain a number that is not finite.');
    }
    return JSON.stringify(value === 0 ? 0 : value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  const members = Object.keys(value)
    .sort()
    .flatMap((key) => {
      const member = value[key];
      return member === undefined ? [] : [`${JSON.stringify(key)}:${canonicalJson(member)}`];
    });
  return `{${members.join(',')}}`;
}

/** The exact string whose UTF-8 bytes are hashed to give the action hash. */
export function canonicalAction(action: Action): string {
  const { tenantId, environment, tool, input, idempotencyKey, connectionId } = ActionSchema.parse(action);
  return canonicalJson({
    v: ACTION_CANONICAL_VERSION,
    tenantId,
    environment,
    tool,
    input,
    idempotencyKey,
    connectionId,
  });
}
