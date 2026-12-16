import {
  type Action,
  ActionSchema,
  type CompiledToolStep,
  type ConnectionId,
  canonicalAction,
  DERIVED_KEY_MAX_LENGTH,
  DERIVED_KEY_PATTERN,
  type Environment,
  type IdempotencyKey,
  IdempotencyKeySchema,
  type JsonObject,
  type JsonValue,
  type McpToolName,
  type Money,
  MoneySchema,
  PlatformError,
  type RunId,
  type Sha256Hex,
  type StepId,
  type TenantId,
  type ToolDescriptor,
} from '@bosun/contracts';
import { hashJson, sha256Hex } from './hashing.ts';

/**
 * Actions and idempotency keys (§6.3, §6.9).
 *
 * The action hash is what an approval binds to and what the ledger compares on a repeated key. The
 * idempotency key is derived here, from what the platform knows about the call, and written over whatever
 * the caller put in the tool's key argument, so a model can neither choose a key nor reuse one.
 */

/** `SHA-256(canonicalAction(action))`. Any change to any field of the action gives another hash. */
export function actionHash(action: Action): Sha256Hex {
  return sha256Hex(canonicalAction(action));
}

/**
 * What the decision of an explicit `approval` step is bound to: the step in its run, and the input it was
 * shown with. There is no tool call, so there is no action to hash.
 */
export function gateActionHash(gate: {
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  stepId: StepId;
  input: JsonObject;
}): Sha256Hex {
  const { tenantId, environment, runId, stepId, input } = gate;
  return hashJson({ tenantId, environment, runId, stepId, input });
}

const KEY_VERSION = 'bosun.idem.v1';

function checkedKey(key: string): IdempotencyKey {
  // Both bounds: the platform's own schema and what a target accepts in its key argument.
  if (key.length > DERIVED_KEY_MAX_LENGTH || !DERIVED_KEY_PATTERN.test(key)) {
    throw new PlatformError('internal', 'A derived idempotency key does not fit the key format.');
  }
  return IdempotencyKeySchema.parse(key);
}

export interface StepKeyInput {
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  stepId: StepId;
  /** The element of a `foreach`, by the key the `foreach` task gave it. */
  itemKey?: string;
  /**
   * The declared business fields with their values in the resolved step input, and the tool they are for.
   * With these the key no longer depends on the run, which also stops a second run of the same business event.
   */
  business?: { tool: McpToolName; fields: readonly string[]; input: JsonObject };
}

/**
 * The idempotency key of a deterministic step's write. It depends only on what identifies the effect, never
 * on the attempt, the time or anything a model produced as a key, so a retry, a redrive and a resumed run
 * all derive the same key.
 *
 * - Without business fields: `step:<stepId>:<sha256>` over tenant, environment, run, step and item.
 * - With business fields: `biz:<sha256>` over tenant, environment, tool and the field values.
 *
 * A readable prefix plus a hash always fits the 128 characters a target accepts, whatever the ids are.
 */
export function deriveIdempotencyKey(input: StepKeyInput): IdempotencyKey {
  const { tenantId, environment, runId, stepId, itemKey, business } = input;
  if (business !== undefined) {
    const values: JsonObject = {};
    for (const field of business.fields) {
      const value = Object.hasOwn(business.input, field) ? business.input[field] : undefined;
      if (value === undefined || value === null) {
        throw new PlatformError(
          'validation',
          `The idempotency key field "${field}" is missing from the step input.`,
          {
            details: { stepId, field },
          },
        );
      }
      values[field] = value;
    }
    return checkedKey(
      `biz:${hashJson({ v: KEY_VERSION, scope: 'business', tenantId, environment, tool: business.tool, fields: values })}`,
    );
  }
  const digest = hashJson({
    v: KEY_VERSION,
    scope: 'step',
    tenantId,
    environment,
    runId,
    stepId,
    itemKey: itemKey ?? null,
  });
  return checkedKey(`step:${stepId}:${digest}`);
}

/**
 * The key of a low-risk write an agent makes. The agent host sends none, so the interceptor derives it from
 * the run, the step, the tool and the arguments without the key argument: the same call repeated after a
 * restart of the agent step finds its recorded result (§6.3, agent step).
 */
export function deriveAgentCallKey(call: {
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  stepId: StepId;
  tool: ToolDescriptor;
  input: JsonObject;
}): IdempotencyKey {
  const { tenantId, environment, runId, stepId, tool } = call;
  const input: JsonObject = { ...call.input };
  if (tool.idempotency.keyArgument !== undefined) delete input[tool.idempotency.keyArgument];
  return checkedKey(
    `agent:${hashJson({ v: KEY_VERSION, scope: 'agent', tenantId, environment, runId, stepId, tool: tool.mcpName, input })}`,
  );
}

const COMPENSATION_PREFIX = 'comp:';

/** The key of the call that undoes a write: `comp:<key of the write>`. Undoing twice is one undo. */
export function compensationKey(original: IdempotencyKey): IdempotencyKey {
  if (original.startsWith(COMPENSATION_PREFIX)) {
    throw new PlatformError('validation', 'A compensation is not itself compensated.');
  }
  return checkedKey(`${COMPENSATION_PREFIX}${original}`);
}

/** True for every tool whose call changes something: anything but a read. */
export function isSideEffecting(tool: Pick<ToolDescriptor, 'risk'>): boolean {
  return tool.risk !== 'read';
}

/**
 * The business key fields that are not arguments of the tool. They tell one effect from another where the
 * target has no field for the difference, such as the generation of a fee that was voided and is due again
 * (`priorVoidedCharges`). They enter the idempotency key and are never sent to the target.
 */
export function keyOnlyFields(
  tool: Pick<ToolDescriptor, 'inputSchema'>,
  keyFields: readonly string[],
): string[] {
  const { properties } = tool.inputSchema;
  const declared =
    typeof properties === 'object' && properties !== null && !Array.isArray(properties) ? properties : {};
  return keyFields.filter((field) => !Object.hasOwn(declared, field));
}

function withoutFields(input: JsonObject, fields: readonly string[]): JsonObject {
  const kept: JsonObject = {};
  for (const name of Object.keys(input)) {
    const value = input[name];
    if (value !== undefined && !fields.includes(name)) kept[name] = value;
  }
  return kept;
}

/**
 * Writes the platform's key into the tool's key argument, replacing whatever was there. A tool without a
 * key argument (mode `none`, and reads) gets its input back unchanged.
 */
export function applyIdempotencyKey(
  tool: ToolDescriptor,
  input: JsonObject,
  key: IdempotencyKey,
): JsonObject {
  const { keyArgument } = tool.idempotency;
  return keyArgument === undefined ? { ...input } : { ...input, [keyArgument]: key };
}

/** Builds the canonical action of a call: the input is the one the target will receive, key included. */
export function buildAction(call: {
  tenantId: TenantId;
  environment: Environment;
  tool: ToolDescriptor;
  input: JsonObject;
  idempotencyKey: IdempotencyKey;
  connectionId: ConnectionId;
}): Action {
  return ActionSchema.parse({
    tenantId: call.tenantId,
    environment: call.environment,
    tool: call.tool.mcpName,
    input: applyIdempotencyKey(call.tool, call.input, call.idempotencyKey),
    idempotencyKey: call.idempotencyKey,
    connectionId: call.connectionId,
  });
}

/** The amount a call of a monetary tool moves, read from the fields its descriptor names. */
export function monetaryAmount(
  tool: Pick<ToolDescriptor, 'monetary' | 'mcpName'>,
  input: JsonObject,
): Money | undefined {
  if (tool.monetary === undefined) return undefined;
  const amountMinor: JsonValue | undefined = input[tool.monetary.amountField];
  const currency: JsonValue | undefined = input[tool.monetary.currencyField];
  const parsed = MoneySchema.safeParse({ amountMinor, currency });
  if (!parsed.success || parsed.data.amountMinor < 0) {
    // A monetary call whose amount cannot be read cannot be held against a limit, so it is refused.
    throw new PlatformError('validation', `The call of ${tool.mcpName} carries no usable amount.`, {
      details: { tool: tool.mcpName },
    });
  }
  return parsed.data;
}

export interface PreparedToolCall {
  /** The arguments to send: the resolved input with the key argument set. */
  readonly input: JsonObject;
  /** Absent for a read. */
  readonly idempotencyKey?: IdempotencyKey;
  readonly action?: Action;
  readonly actionHash?: Sha256Hex;
  readonly amount?: Money;
}

/**
 * Everything the executor needs to make a tool step's call, from the compiled step and its resolved input:
 * the key, the arguments with the key written in, and for a write the action and its hash. Key-only fields
 * (`keyOnlyFields`) are read for the key and left out of the arguments.
 */
export function prepareToolCall(call: {
  step: CompiledToolStep;
  tool: ToolDescriptor;
  tenantId: TenantId;
  environment: Environment;
  runId: RunId;
  itemKey?: string;
  input: JsonObject;
  connectionId: ConnectionId;
}): PreparedToolCall {
  const { step, tool, tenantId, environment, runId, itemKey, input, connectionId } = call;
  const { keyFields } = step.idempotency;
  const args = keyFields === undefined ? { ...input } : withoutFields(input, keyOnlyFields(tool, keyFields));
  if (!isSideEffecting(tool)) return { input: args };
  const idempotencyKey = deriveIdempotencyKey({
    tenantId,
    environment,
    runId,
    stepId: step.id,
    ...(itemKey === undefined ? {} : { itemKey }),
    ...(keyFields === undefined ? {} : { business: { tool: tool.mcpName, fields: keyFields, input } }),
  });
  const action = buildAction({ tenantId, environment, tool, input: args, idempotencyKey, connectionId });
  const amount = monetaryAmount(tool, action.input);
  return {
    input: action.input,
    idempotencyKey,
    action,
    actionHash: actionHash(action),
    ...(amount === undefined ? {} : { amount }),
  };
}

/** The call that undoes a committed write: the compensating tool, keyed `comp:<key of the write>`. */
export function prepareCompensation(call: {
  tenantId: TenantId;
  environment: Environment;
  /** The compensating tool. */
  tool: ToolDescriptor;
  /** The compensation input, already resolved against the run state and the result of the write. */
  input: JsonObject;
  /** The key of the write being undone. */
  originalKey: IdempotencyKey;
  connectionId: ConnectionId;
}): Required<Pick<PreparedToolCall, 'input' | 'idempotencyKey' | 'action' | 'actionHash'>> {
  const idempotencyKey = compensationKey(call.originalKey);
  const action = buildAction({
    tenantId: call.tenantId,
    environment: call.environment,
    tool: call.tool,
    input: call.input,
    idempotencyKey,
    connectionId: call.connectionId,
  });
  return { input: action.input, idempotencyKey, action, actionHash: actionHash(action) };
}
