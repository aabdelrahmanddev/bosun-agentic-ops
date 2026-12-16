import {
  type Action,
  ConnectionIdSchema,
  DERIVED_KEY_MAX_LENGTH,
  DERIVED_KEY_PATTERN,
  IdempotencyKeySchema,
  StepIdSchema,
  TenantIdSchema,
} from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  actionHash,
  applyIdempotencyKey,
  buildAction,
  compensationKey,
  deriveAgentCallKey,
  deriveIdempotencyKey,
  gateActionHash,
  isSideEffecting,
  keyOnlyFields,
  monetaryAmount,
  prepareCompensation,
  prepareToolCall,
  validateJsonSchema,
} from '../src/index.ts';
import {
  CONNECTION_ID,
  compiledBundle,
  OTHER_RUN_ID,
  OTHER_TENANT,
  POST_FEES,
  RUN_ID,
  TENANT,
  tool,
} from './support/fixtures.ts';

const postCharge = tool('tms___postCharge');
const chargeInput = {
  reference: 'HF-SEA-10023',
  containerNo: 'MSKU1234565',
  chargeType: 'REWEIGH_FEE',
  amountMinor: 18000,
  currency: 'EUR',
};
const base = { tenantId: TENANT, environment: 'test', runId: RUN_ID, stepId: POST_FEES } as const;

function action(): Action {
  const idempotencyKey = deriveIdempotencyKey({ ...base, itemKey: 'MSKU1234565' });
  return buildAction({
    tenantId: TENANT,
    environment: 'test',
    tool: postCharge,
    input: chargeInput,
    idempotencyKey,
    connectionId: CONNECTION_ID,
  });
}

describe('actionHash', () => {
  it('is the same for the same action, whatever the order of the keys', () => {
    const first = action();
    const reordered: Action = { ...first, input: Object.fromEntries(Object.entries(first.input).reverse()) };
    expect(actionHash(first)).toMatch(/^[0-9a-f]{64}$/);
    expect(actionHash(reordered)).toBe(actionHash(first));
  });

  it('changes when any field of the action changes', () => {
    const original = action();
    const variants: Action[] = [
      { ...original, tenantId: OTHER_TENANT },
      { ...original, environment: 'prod' },
      { ...original, tool: tool('tms___voidCharge').mcpName },
      { ...original, idempotencyKey: IdempotencyKeySchema.parse('step:post-fees:other') },
      { ...original, connectionId: ConnectionIdSchema.parse('con_01JF4ZKF0W2T4Y6A8C0E3G5J7N') },
      ...Object.keys(original.input).map((field) => ({
        ...original,
        input: { ...original.input, [field]: 'changed' },
      })),
      { ...original, input: { ...original.input, amountMinor: 18001 } },
      { ...original, input: { ...original.input, extra: true } },
    ];
    const hashes = new Set(variants.map(actionHash));
    expect(hashes.size).toBe(variants.length);
    expect(hashes.has(actionHash(original))).toBe(false);
  });

  it('binds the decision of an approval gate to the step and the input it was shown with', () => {
    const gate = { ...base, input: { totalFeeMinor: 36000 } };
    expect(gateActionHash(gate)).toBe(gateActionHash({ ...gate }));
    expect(gateActionHash({ ...gate, input: { totalFeeMinor: 36001 } })).not.toBe(gateActionHash(gate));
    expect(gateActionHash({ ...gate, runId: OTHER_RUN_ID })).not.toBe(gateActionHash(gate));
  });
});

describe('deriveIdempotencyKey', () => {
  it('is stable: a retry, a redrive and a resumed run derive the same key', () => {
    const first = deriveIdempotencyKey({ ...base, itemKey: 'MSKU1234565' });
    for (let attempt = 0; attempt < 5; attempt += 1) {
      expect(deriveIdempotencyKey({ ...base, itemKey: 'MSKU1234565' })).toBe(first);
    }
    expect(first).toMatch(/^step:post-fees:[0-9a-f]{64}$/);
  });

  it('differs by tenant, environment, run, step and element', () => {
    const keys = [
      deriveIdempotencyKey(base),
      deriveIdempotencyKey({ ...base, tenantId: OTHER_TENANT }),
      deriveIdempotencyKey({ ...base, environment: 'prod' }),
      deriveIdempotencyKey({ ...base, runId: OTHER_RUN_ID }),
      deriveIdempotencyKey({ ...base, stepId: StepIdSchema.parse('correct-weight') }),
      deriveIdempotencyKey({ ...base, itemKey: 'MSKU1234565' }),
      deriveIdempotencyKey({ ...base, itemKey: 'CSQU3054383' }),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });

  it('with business fields, identifies the business event and not the run', () => {
    const business = {
      tool: postCharge.mcpName,
      fields: ['reference', 'containerNo', 'chargeType'],
      input: chargeInput,
    };
    const key = deriveIdempotencyKey({ ...base, business });
    expect(key).toMatch(/^biz:[0-9a-f]{64}$/);
    // A second run of the same manifest derives the same key, so the charge is not posted twice.
    expect(deriveIdempotencyKey({ ...base, runId: OTHER_RUN_ID, itemKey: 'x', business })).toBe(key);
    // A field that is not declared does not change the key; a declared one does.
    expect(
      deriveIdempotencyKey({ ...base, business: { ...business, input: { ...chargeInput, amountMinor: 1 } } }),
    ).toBe(key);
    expect(
      deriveIdempotencyKey({
        ...base,
        business: { ...business, input: { ...chargeInput, containerNo: 'CSQU3054383' } },
      }),
    ).not.toBe(key);
    expect(deriveIdempotencyKey({ ...base, tenantId: OTHER_TENANT, business })).not.toBe(key);
    expect(deriveIdempotencyKey({ ...base, environment: 'prod', business })).not.toBe(key);
  });

  it('refuses a business key whose field is missing, rather than hashing a hole', () => {
    const business = { tool: postCharge.mcpName, fields: ['reference', 'invoiceNo'], input: chargeInput };
    expect(() => deriveIdempotencyKey({ ...base, business })).toThrowError(/invoiceNo/);
    expect(() =>
      deriveIdempotencyKey({
        ...base,
        business: { ...business, input: { ...chargeInput, invoiceNo: null } },
      }),
    ).toThrowError(/invoiceNo/);
  });

  it('always fits what a target accepts: the pattern and 128 characters, for the longest ids', () => {
    const longest = {
      tenantId: TenantIdSchema.parse('t'.repeat(20)),
      environment: 'prod',
      runId: RUN_ID,
      stepId: StepIdSchema.parse('s'.repeat(40)),
      itemKey: 'k'.repeat(64),
    } as const;
    const stepKey = deriveIdempotencyKey(longest);
    const businessKey = deriveIdempotencyKey({
      ...longest,
      business: { tool: postCharge.mcpName, fields: ['reference'], input: { reference: 'r'.repeat(5000) } },
    });
    const agentKey = deriveAgentCallKey({
      ...longest,
      tool: tool('tms___createException'),
      input: { summary: 'x'.repeat(5000) },
    });
    const keys = [
      stepKey,
      businessKey,
      agentKey,
      compensationKey(stepKey),
      compensationKey(businessKey),
      compensationKey(agentKey),
    ];
    for (const key of keys) {
      expect(key).toMatch(DERIVED_KEY_PATTERN);
      expect(key.length).toBeLessThanOrEqual(DERIVED_KEY_MAX_LENGTH);
      expect(IdempotencyKeySchema.safeParse(key).success).toBe(true);
    }
    // The longest form: "comp:" + "step:" + 40 + ":" + 64.
    expect(compensationKey(stepKey).length).toBe(115);
    expect(DERIVED_KEY_MAX_LENGTH).toBe(128);
  });

  it('keys a compensation by the write it undoes, once', () => {
    const key = deriveIdempotencyKey(base);
    expect(compensationKey(key)).toBe(`comp:${key}`);
    expect(() => compensationKey(compensationKey(key))).toThrowError(/not itself compensated/);
  });

  it('keys an agent write by its arguments without the key argument, so a model cannot choose it', () => {
    const createException = tool('tms___createException');
    const input = {
      reference: 'HF-SEA-10023',
      kind: 'WEIGHT_DISCREPANCY',
      summary: 'Over by 7 %',
      evidence: [],
    };
    const call = { ...base, tool: createException, input };
    const key = deriveAgentCallKey(call);
    expect(key).toMatch(/^agent:[0-9a-f]{64}$/);
    expect(deriveAgentCallKey({ ...call, input: { ...input, clientRef: 'chosen-by-the-model' } })).toBe(key);
    expect(deriveAgentCallKey({ ...call, input: { ...input, summary: 'Over by 8 %' } })).not.toBe(key);
    expect(deriveAgentCallKey({ ...call, runId: OTHER_RUN_ID })).not.toBe(key);
  });
});

describe('applyIdempotencyKey and buildAction', () => {
  it('overwrites whatever the caller put in the key argument', () => {
    const key = deriveIdempotencyKey(base);
    const applied = applyIdempotencyKey(
      postCharge,
      { ...chargeInput, idempotencyKey: 'chosen-by-a-model' },
      key,
    );
    expect(applied.idempotencyKey).toBe(key);
    expect(
      buildAction({
        tenantId: TENANT,
        environment: 'test',
        tool: postCharge,
        input: { ...chargeInput, idempotencyKey: 'x' },
        idempotencyKey: key,
        connectionId: CONNECTION_ID,
      }).input.idempotencyKey,
    ).toBe(key);
  });

  it('leaves the input of a tool without a key argument unchanged, as a copy', () => {
    const input = { channel: 'ocean-import', text: 'Handled' };
    const applied = applyIdempotencyKey(tool('slack___postMessage'), input, deriveIdempotencyKey(base));
    expect(applied).toEqual(input);
    expect(applied).not.toBe(input);
  });

  it('knows which tools change something', () => {
    expect(isSideEffecting(tool('tms___getShipment'))).toBe(false);
    for (const name of [
      'tms___createException',
      'tms___correctWeight',
      'tms___postCharge',
      'tms___cancelShipment',
      'mail___sendEmail',
    ]) {
      expect(isSideEffecting(tool(name))).toBe(true);
    }
  });

  it('reads the amount of a monetary call and refuses one it cannot read', () => {
    expect(monetaryAmount(postCharge, chargeInput)).toEqual({ amountMinor: 18000, currency: 'EUR' });
    expect(monetaryAmount(tool('tms___correctWeight'), chargeInput)).toBeUndefined();
    for (const broken of [
      { ...chargeInput, amountMinor: '18000' },
      { ...chargeInput, amountMinor: 180.5 },
      { ...chargeInput, amountMinor: -1 },
      { ...chargeInput, currency: 'euro' },
      { reference: 'x' },
    ]) {
      expect(() => monetaryAmount(postCharge, broken)).toThrowError(/no usable amount/);
    }
  });
});

describe('prepareToolCall and prepareCompensation', () => {
  const plan = compiledBundle().plan;
  const step = (id: string) => {
    const found = plan?.steps.find((candidate) => candidate.id === id);
    if (found?.kind !== 'tool') throw new Error(`no tool step ${id}`);
    return found;
  };
  const common = {
    tenantId: TENANT,
    environment: 'test',
    runId: RUN_ID,
    connectionId: CONNECTION_ID,
  } as const;

  it('prepares a write: business key, key written into the arguments, action, hash and amount', () => {
    const prepared = prepareToolCall({
      ...common,
      step: step('post-fees'),
      tool: postCharge,
      itemKey: 'MSKU1234565',
      input: chargeInput,
    });
    expect(prepared.idempotencyKey).toMatch(/^biz:/);
    expect(prepared.input).toEqual({ ...chargeInput, idempotencyKey: prepared.idempotencyKey });
    expect(prepared.action?.input).toEqual(prepared.input);
    expect(prepared.actionHash).toBe(prepared.action === undefined ? '' : actionHash(prepared.action));
    expect(prepared.amount).toEqual({ amountMinor: 18000, currency: 'EUR' });
    // The same call prepared again, in another attempt, is the same action.
    const again = prepareToolCall({
      ...common,
      step: step('post-fees'),
      tool: postCharge,
      itemKey: 'MSKU1234565',
      input: chargeInput,
    });
    expect(again.actionHash).toBe(prepared.actionHash);
  });

  it('prepares a write without business fields under a step-scoped key per element', () => {
    const notify = step('notify-team');
    const prepared = prepareToolCall({
      ...common,
      step: notify,
      tool: tool('slack___postMessage'),
      input: { channel: 'c', text: 't' },
    });
    expect(prepared.idempotencyKey).toMatch(/^step:notify-team:/);
    // No key argument: the arguments are sent as they are, and the ledger still has a key.
    expect(prepared.input).toEqual({ channel: 'c', text: 't' });
    expect(prepared.amount).toBeUndefined();
  });

  it('prepares a read without a key or an action', () => {
    const prepared = prepareToolCall({
      ...common,
      step: step('booking'),
      tool: tool('tms___getShipment'),
      input: { reference: 'HF-SEA-10023' },
    });
    expect(prepared).toEqual({ input: { reference: 'HF-SEA-10023' } });
  });

  describe('a business key with a charge generation the tool does not take', () => {
    // The post-fee step of the reference workflow keys on the fee rule's priorVoidedCharges.
    const generational = {
      ...step('post-fees'),
      idempotency: {
        ...step('post-fees').idempotency,
        keyFields: ['reference', 'containerNo', 'chargeType', 'priorVoidedCharges'],
      },
    };
    const post = (priorVoidedCharges: number, runId = RUN_ID) =>
      prepareToolCall({
        ...common,
        runId,
        step: generational,
        tool: postCharge,
        itemKey: 'MSKU1234565',
        input: { ...chargeInput, priorVoidedCharges },
      });

    it('names only the fields the tool has no argument for', () => {
      expect(keyOnlyFields(postCharge, generational.idempotency.keyFields)).toEqual(['priorVoidedCharges']);
      expect(keyOnlyFields(postCharge, ['reference', 'containerNo'])).toEqual([]);
    });

    it('is one key for two runs that see the same charges, so a concurrent run posts no second fee', () => {
      const first = post(0);
      const concurrent = post(0, OTHER_RUN_ID);
      expect(concurrent.idempotencyKey).toBe(first.idempotencyKey);
      expect(concurrent.actionHash).toBe(first.actionHash);
    });

    it('is a new key once the fee was voided, so the fee due again is posted and not replayed', () => {
      const keys = [0, 1, 2].map((generation) => post(generation).idempotencyKey);
      expect(new Set(keys).size).toBe(3);
      // The approval binds to the action hash, and the key is part of the action.
      expect(post(1).actionHash).not.toBe(post(0).actionHash);
    });

    it('sends the generation nowhere: the arguments are the tool’s own, with the key written in', () => {
      const prepared = post(1);
      expect(prepared.input).toEqual({ ...chargeInput, idempotencyKey: prepared.idempotencyKey });
      expect(prepared.action?.input).not.toHaveProperty('priorVoidedCharges');
      expect(validateJsonSchema(postCharge.inputSchema, prepared.input)).toEqual({ valid: true });
    });
  });

  it('prepares the call that undoes a write under comp:<key>', () => {
    const write = prepareToolCall({
      ...common,
      step: step('post-fees'),
      tool: postCharge,
      itemKey: 'MSKU1234565',
      input: chargeInput,
    });
    if (write.idempotencyKey === undefined) throw new Error('no key');
    const undo = prepareCompensation({
      tenantId: TENANT,
      environment: 'test',
      tool: tool('tms___voidCharge'),
      input: { chargeId: 'chg_1', reason: 'Run failed after the charge was posted' },
      originalKey: write.idempotencyKey,
      connectionId: CONNECTION_ID,
    });
    expect(undo.idempotencyKey).toBe(`comp:${write.idempotencyKey}`);
    expect(undo.input.idempotencyKey).toBe(undo.idempotencyKey);
    expect(undo.action.tool).toBe('tms___voidCharge');
    expect(undo.actionHash).toBe(actionHash(undo.action));
  });
});
