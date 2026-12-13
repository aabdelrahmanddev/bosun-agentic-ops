import { describe, expect, it } from 'vitest';
import { ActionSchema, canonicalAction, canonicalJson, isPlatformError } from '../src/index.ts';
import { clone, postChargeAction } from './fixtures.ts';

describe('canonicalJson', () => {
  it('sorts object keys at every depth and writes no whitespace', () => {
    expect(canonicalJson({ b: 1, a: { d: [3, { z: null, y: true }], c: 'x' } })).toBe(
      '{"a":{"c":"x","d":[3,{"y":true,"z":null}]},"b":1}',
    );
  });

  it('gives the same string whatever order the keys were written in', () => {
    const one = canonicalJson({ reference: 'HF-SEA-10023', amountMinor: 18000, currency: 'EUR' });
    const two = canonicalJson({ currency: 'EUR', reference: 'HF-SEA-10023', amountMinor: 18000 });

    expect(one).toBe(two);
  });

  it('keeps the order of arrays', () => {
    expect(canonicalJson(['b', 'a'])).toBe('["b","a"]');
  });

  it('escapes strings as JSON does and keeps non-ASCII characters', () => {
    expect(canonicalJson({ text: 'Gebühr "€180"\n' })).toBe('{"text":"Gebühr \\"€180\\"\\n"}');
  });

  it('writes primitives, empty containers and negative zero', () => {
    expect(canonicalJson(null)).toBe('null');
    expect(canonicalJson(false)).toBe('false');
    expect(canonicalJson(-0)).toBe('0');
    expect(canonicalJson({})).toBe('{}');
    expect(canonicalJson([])).toBe('[]');
  });

  it('sorts keys by code unit, so upper case comes before lower case', () => {
    expect(canonicalJson({ b: 1, B: 2, a: 3 })).toBe('{"B":2,"a":3,"b":1}');
  });

  it('parses back to an equal value', () => {
    const value = { z: [1, 2, { k: 'v' }], a: { n: null } };

    expect(JSON.parse(canonicalJson(value))).toEqual(value);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY])('refuses %s', (number) => {
    let thrown: unknown;
    try {
      canonicalJson({ amountMinor: number });
    } catch (error) {
      thrown = error;
    }

    expect(isPlatformError(thrown, 'validation')).toBe(true);
  });
});

describe('canonicalAction', () => {
  it('is stable for the same action written in a different key order', () => {
    const action = ActionSchema.parse(postChargeAction);
    const reordered = ActionSchema.parse({
      connectionId: postChargeAction.connectionId,
      idempotencyKey: postChargeAction.idempotencyKey,
      input: Object.fromEntries(Object.entries(postChargeAction.input).reverse()),
      tool: postChargeAction.tool,
      environment: postChargeAction.environment,
      tenantId: postChargeAction.tenantId,
    });

    expect(canonicalAction(reordered)).toBe(canonicalAction(action));
    expect(canonicalAction(action).startsWith('{"connectionId":')).toBe(true);
    expect(canonicalAction(action)).toContain('"v":"bosun.action.v1"');
  });

  it.each([
    ['the tenant', (action: typeof postChargeAction) => (action.tenantId = 'northwind')],
    ['the environment', (action: typeof postChargeAction) => (action.environment = 'prod')],
    ['the tool', (action: typeof postChargeAction) => (action.tool = 'tms___voidCharge')],
    ['the amount', (action: typeof postChargeAction) => (action.input.amountMinor = 18001)],
    ['the idempotency key', (action: typeof postChargeAction) => (action.idempotencyKey = 'biz:0000')],
    [
      'the connection',
      (action: typeof postChargeAction) => (action.connectionId = 'con_01JF4ZKF0W2T4Y6A8C0E3G5J7N'),
    ],
  ])('changes when %s changes', (_name, change) => {
    const changed = clone(postChargeAction);
    change(changed);

    expect(canonicalAction(ActionSchema.parse(changed))).not.toBe(
      canonicalAction(ActionSchema.parse(postChargeAction)),
    );
  });

  it('rejects an action with an unknown field', () => {
    expect(ActionSchema.safeParse({ ...postChargeAction, approvedBy: 'carla' }).success).toBe(false);
  });
});
