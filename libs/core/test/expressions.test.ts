import { describe, expect, it } from 'vitest';
import {
  EXPRESSION_FUNCTIONS,
  ExpressionError,
  type ExpressionScope,
  hasExpression,
  parseTemplate,
  referencesOf,
  resolveForeach,
  resolveInput,
  resolveTemplate,
  stringsIn,
} from '../src/index.ts';

const scope: ExpressionScope = {
  trigger: { documentRef: 'hanse/test/payloads/manifest.pdf', carrier: { code: 'MSC' } },
  steps: {
    extract: { shipmentRef: 'HF-SEA-10023', containers: [{ containerNo: 'MSKU1234565', grossKg: 21500 }] },
    validate: {
      overweightContainers: [{ containerNo: 'MSKU1234565', declaredKg: 20000, comparedKg: 21500 }],
      reweighFeeMinor: 18000,
      totalFeeMinor: 36000,
      clean: false,
      nothing: null,
    },
    'post-fees': [{ chargeId: 'chg_1' }, { chargeId: 'chg_2' }],
  },
  item: { containerNo: 'MSKU1234565', declaredKg: 20000 },
};

const failure = (run: () => unknown): ExpressionError => {
  try {
    run();
  } catch (thrown) {
    if (thrown instanceof ExpressionError) return thrown;
    throw thrown;
  }
  throw new Error('expected an ExpressionError');
};

describe('resolveTemplate', () => {
  it('keeps the type of a string that is one expression', () => {
    expect(resolveTemplate('{{steps.validate.reweighFeeMinor}}', scope)).toBe(18000);
    expect(resolveTemplate('{{ steps.validate.clean }}', scope)).toBe(false);
    expect(resolveTemplate('{{steps.validate.nothing}}', scope)).toBeNull();
    expect(resolveTemplate('{{steps.validate.overweightContainers}}', scope)).toEqual([
      { containerNo: 'MSKU1234565', declaredKg: 20000, comparedKg: 21500 },
    ]);
    expect(resolveTemplate('{{trigger.carrier}}', scope)).toEqual({ code: 'MSC' });
  });

  it('writes expressions into a text, and leaves a text without expressions alone', () => {
    expect(
      resolveTemplate('Weight correction on {{steps.extract.shipmentRef}} ({{item.declaredKg}} kg)', scope),
    ).toBe('Weight correction on HF-SEA-10023 (20000 kg)');
    expect(resolveTemplate('no expression } here', scope)).toBe('no expression } here');
    expect(hasExpression('a {{b}}')).toBe(true);
    expect(hasExpression('plain')).toBe(false);
  });

  it('reads list elements, step ids with hyphens, and the item and result of the scope', () => {
    expect(resolveTemplate('{{steps.extract.containers[0].containerNo}}', scope)).toBe('MSKU1234565');
    expect(resolveTemplate('{{steps.post-fees[1].chargeId}}', scope)).toBe('chg_2');
    expect(resolveTemplate('{{item.containerNo}}', scope)).toBe('MSKU1234565');
    expect(resolveTemplate('{{result.chargeId}}', { ...scope, result: { chargeId: 'chg_9' } })).toBe('chg_9');
  });

  it('offers a fixed set of functions', () => {
    expect(EXPRESSION_FUNCTIONS).toEqual(['concat', 'default', 'formatMinor', 'length', 'sum']);
    expect(resolveTemplate('{{length(steps.validate.overweightContainers)}}', scope)).toBe(1);
    expect(resolveTemplate('{{length(steps.extract.shipmentRef)}}', scope)).toBe(12);
    expect(resolveTemplate('{{concat(steps.extract.shipmentRef, "/", 7, true)}}', scope)).toBe(
      'HF-SEA-10023/7true',
    );
    expect(resolveTemplate('{{sum(steps.extract.containers, "grossKg")}}', scope)).toBe(21500);
    expect(resolveTemplate('{{formatMinor(steps.validate.totalFeeMinor, "EUR")}}', scope)).toBe('360.00 EUR');
    expect(resolveTemplate('{{default(steps.investigate.customerNote, "No discrepancy.")}}', scope)).toBe(
      'No discrepancy.',
    );
    expect(resolveTemplate('{{default(steps.extract.shipmentRef, "none")}}', scope)).toBe('HF-SEA-10023');
    expect(resolveTemplate('{{concat(\'single\', "double")}}', scope)).toBe('singledouble');
  });

  it('reports an unknown path with where it is', () => {
    const source = 'Ref {{steps.extract.shipmentReference}}';
    const error = failure(() => resolveTemplate(source, scope));
    expect(error.kind).toBe('unknown_path');
    expect(error.code).toBe('validation');
    expect(error.source).toBe(source);
    expect(source.slice(error.offset)).toMatch(/^shipmentReference/);
    expect(error.message).toContain('at character');
    expect(failure(() => resolveTemplate('{{steps.nowhere.x}}', scope)).kind).toBe('unknown_path');
    expect(failure(() => resolveTemplate('{{steps.extract.containers[3].containerNo}}', scope)).kind).toBe(
      'unknown_path',
    );
    expect(failure(() => resolveTemplate('{{item.containerNo}}', { trigger: {}, steps: {} })).kind).toBe(
      'unknown_path',
    );
    expect(failure(() => resolveTemplate('{{steps.extract.shipmentRef.length}}', scope)).kind).toBe(
      'unknown_path',
    );
  });

  it('reports an unknown function, a wrong number of arguments and a wrong type', () => {
    const unknown = failure(() => resolveTemplate('{{upper(steps.extract.shipmentRef)}}', scope));
    expect(unknown.kind).toBe('unknown_function');
    expect(unknown.offset).toBe(2);
    expect(failure(() => resolveTemplate('{{length()}}', scope)).kind).toBe('arity');
    expect(failure(() => resolveTemplate('{{length(1, 2)}}', scope)).kind).toBe('arity');
    expect(failure(() => resolveTemplate('{{length(steps.validate.reweighFeeMinor)}}', scope)).kind).toBe(
      'type',
    );
    expect(
      failure(() => resolveTemplate('{{sum(steps.extract.containers, "containerNo")}}', scope)).kind,
    ).toBe('type');
    expect(failure(() => resolveTemplate('{{formatMinor(18000, "euros")}}', scope)).kind).toBe('type');
    expect(failure(() => resolveTemplate('List: {{steps.validate.overweightContainers}}', scope)).kind).toBe(
      'type',
    );
  });

  it.each([
    '{{}}',
    '{{ }}',
    '{{steps.}}',
    '{{steps.extract[}}',
    '{{steps.extract[-1]}}',
    '{{steps.extract["x"]}}',
    '{{length(steps.extract}}',
    '{{"unterminated}}',
    '{{steps.extract.shipmentRef',
    '{{1 + 2}}',
    '{{steps.extract.shipmentRef; process.exit()}}',
    '{{steps.extract.shipmentRef}} {{',
  ])('refuses %j as a syntax error', (source) => {
    expect(failure(() => parseTemplate(source)).kind).toBe('syntax');
  });

  it('never reaches a prototype, a constructor or anything outside the run state', () => {
    for (const source of [
      '{{steps.extract.constructor}}',
      '{{steps.extract.__proto__}}',
      '{{steps.constructor}}',
      '{{steps.extract.containers.length}}',
      '{{steps.extract.shipmentRef.toString}}',
      '{{trigger.hasOwnProperty}}',
    ]) {
      expect(failure(() => resolveTemplate(source, scope)).kind, source).toBe('unknown_path');
    }
    expect(failure(() => resolveTemplate('{{process.env}}', scope)).kind).toBe('unknown_root');
    expect(failure(() => resolveTemplate('{{globalThis}}', scope)).kind).toBe('unknown_root');
    expect(failure(() => resolveTemplate('{{constructor(1)}}', scope)).kind).toBe('unknown_function');
    expect(failure(() => resolveTemplate('{{toString()}}', scope)).kind).toBe('unknown_function');
    expect(failure(() => resolveTemplate('{{hasOwnProperty("x")}}', scope)).kind).toBe('unknown_function');
  });
});

describe('resolveInput and resolveForeach', () => {
  it('resolves every string of a step input, at any depth, and keeps other values', () => {
    expect(
      resolveInput(
        {
          reference: '{{steps.extract.shipmentRef}}',
          amountMinor: '{{steps.validate.reweighFeeMinor}}',
          currency: 'EUR',
          nested: { list: ['{{item.containerNo}}', 7, null, true], text: 'for {{item.containerNo}}' },
        },
        scope,
      ),
    ).toEqual({
      reference: 'HF-SEA-10023',
      amountMinor: 18000,
      currency: 'EUR',
      nested: { list: ['MSKU1234565', 7, null, true], text: 'for MSKU1234565' },
    });
  });

  it('resolves a foreach to a list and refuses anything else', () => {
    expect(resolveForeach('{{steps.validate.overweightContainers}}', scope)).toHaveLength(1);
    expect(failure(() => resolveForeach('{{steps.validate.reweighFeeMinor}}', scope)).kind).toBe('type');
    expect(failure(() => resolveForeach('{{steps.validate.missing}}', scope)).kind).toBe('unknown_path');
  });
});

describe('static analysis', () => {
  it('lists the paths a string reads, and marks the ones a default() covers', () => {
    const references = referencesOf(
      '{{concat(steps.extract.shipmentRef, default(steps.investigate.note, item.containerNo))}} {{result.id}}',
    );
    expect(references.map(({ root, segments, optional }) => ({ root, segments, optional }))).toEqual([
      { root: 'steps', segments: ['extract', 'shipmentRef'], optional: false },
      { root: 'steps', segments: ['investigate', 'note'], optional: true },
      { root: 'item', segments: ['containerNo'], optional: false },
      { root: 'result', segments: ['id'], optional: false },
    ]);
    expect(referencesOf('{{steps.post-fees[0].chargeId}}')[0]?.segments).toEqual([
      'post-fees',
      0,
      'chargeId',
    ]);
    expect(referencesOf('plain text')).toEqual([]);
  });

  it('finds every string in a JSON value with its path', () => {
    expect(stringsIn({ a: 'x', b: [1, { c: 'y' }], d: null })).toEqual([
      { path: ['a'], text: 'x' },
      { path: ['b', 1, 'c'], text: 'y' },
    ]);
  });
});
