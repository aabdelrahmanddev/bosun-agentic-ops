import { type JsonObject, PlatformError } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  checkContainerNumber,
  createRuleRegistry,
  evaluateRuleStep,
  FREIGHT_RULES,
  iso6346CheckDigit,
  possiblePorts,
  type RuleDefinition,
  StepError,
  toStepError,
} from '../src/index.ts';

const TOLERANCE = { iri: 'ont:WeightToleranceRule', parameters: { tolerancePct: 5 } };
const FEE = {
  iri: 'ont:ReweighFeeRule',
  parameters: { thresholdPct: 5, feeAmountMinor: 18000, feeCurrency: 'EUR', feeChargeType: 'REWEIGH' },
};
const LIMIT = { iri: 'ont:WeightCorrectionLimitRule', parameters: { limitPct: 10 } };
const CHECK_DIGIT = { iri: 'ont:Iso6346CheckDigit', parameters: { checkAlgorithm: 'ISO6346-MOD11' } };

const rule = (iri: string): RuleDefinition => {
  const definition = FREIGHT_RULES.get(iri);
  if (definition === undefined) throw new Error(`no rule ${iri}`);
  return definition;
};

/** One container declared at 20 000 kg and compared at `comparedKg`. */
const one = (comparedKg: number): JsonObject => ({
  declared: [{ containerNo: 'MSKU1234565', declaredKg: 20000 }],
  compared: [{ containerNo: 'MSKU1234565', comparedKg }],
});

const validation = (run: () => unknown): PlatformError => {
  try {
    run();
  } catch (thrown) {
    if (thrown instanceof PlatformError) return thrown;
    throw thrown;
  }
  throw new Error('expected a PlatformError');
};

describe('ISO 6346 check digit', () => {
  it.each([
    // The worked example of the standard's descriptions, and numbers computed by hand from the same table.
    ['CSQU305438', 3],
    ['MSKU123456', 5],
    ['TGHU765432', 0],
    ['HLXU123456', 1],
    ['MSKU000008', 0],
  ])('of %s is %i', (firstTen, digit) => {
    expect(iso6346CheckDigit(firstTen)).toBe(digit);
    expect(checkContainerNumber(`${firstTen}${digit}`)).toEqual({ valid: true });
  });

  it('computes the documented example step by step', () => {
    // C=13 S=30 Q=28 U=32 (the table skips 11, 22 and 33), then 3 0 5 4 3 8, weighted 1, 2, 4 ... 512:
    // the sum is 6185, and 6185 mod 11 is 3.
    const values = [13, 30, 28, 32, 3, 0, 5, 4, 3, 8];
    const sum = values.reduce((total, value, index) => total + value * 2 ** index, 0);
    expect(sum).toBe(6185);
    expect((sum % 11) % 10).toBe(3);
    expect(iso6346CheckDigit('CSQU305438')).toBe(3);
  });

  it('maps a remainder of 10 to the digit 0', () => {
    // MSKU000008 and TGHU765432 above both leave 10: the standard advises against such numbers but they exist.
    expect(iso6346CheckDigit('MSKU000008')).toBe(0);
  });

  it('catches a wrong digit, a wrong letter and two swapped digits', () => {
    expect(checkContainerNumber('CSQU3054384')).toEqual({ valid: false, reason: 'check_digit', expected: 3 });
    expect(checkContainerNumber('CSQU3054373').valid).toBe(false);
    expect(checkContainerNumber('CSRU3054383').valid).toBe(false);
    expect(checkContainerNumber('CSQU3504383').valid).toBe(false);
  });

  it.each([
    '',
    'CSQU305438',
    'CSQU30543833',
    'csqu3054383',
    'CSQ13054383',
    'CSQU 3054383',
    'CSQU30543A3',
    '12345678901',
  ])('refuses %j as not a container number', (containerNo) => {
    expect(checkContainerNumber(containerNo)).toEqual({ valid: false, reason: 'format' });
  });

  it('gives no digit for anything but four letters and six digits', () => {
    expect(iso6346CheckDigit('CSQU30543')).toBeUndefined();
    expect(iso6346CheckDigit('CSQU3054383')).toBeUndefined();
    expect(iso6346CheckDigit('csqu305438')).toBeUndefined();
  });
});

describe('ont:WeightToleranceRule', () => {
  const evaluate = (input: JsonObject, tolerancePct = 5) =>
    rule('ont:WeightToleranceRule').evaluate({ tolerancePct }, input);

  it('treats exactly the tolerance as within it, and one kilogram more as a discrepancy', () => {
    expect(evaluate(one(21000)).port).toBe('clean');
    expect(evaluate(one(19000)).port).toBe('clean');
    expect(evaluate(one(21001)).port).toBe('discrepancy');
    expect(evaluate(one(18999)).port).toBe('discrepancy');
    expect(evaluate(one(20000)).port).toBe('clean');
  });

  it('compares without division, so a weight that does not divide evenly is decided exactly', () => {
    const input = (comparedKg: number): JsonObject => ({
      declared: [{ containerNo: 'MSKU1234565', declaredKg: 19999 }],
      compared: [{ containerNo: 'MSKU1234565', comparedKg }],
    });
    // 5 % of 19 999 kg is 999.95 kg: 20 998 is within, 20 999 is beyond.
    expect(evaluate(input(20998)).port).toBe('clean');
    expect(evaluate(input(20999)).port).toBe('discrepancy');
  });

  it('sorts the lines into over, under and within, and cites the rule and its parameter', () => {
    const outcome = evaluate({
      declared: [
        { containerNo: 'MSKU1234565', declaredKg: 20000 },
        { containerNo: 'CSQU3054383', declaredKg: 18000 },
        { containerNo: 'TGHU7654320', declaredKg: 24000 },
      ],
      compared: [
        { containerNo: 'MSKU1234565', comparedKg: 21500 },
        { containerNo: 'CSQU3054383', comparedKg: 16000 },
        { containerNo: 'TGHU7654320', comparedKg: 24100 },
      ],
    });
    expect(outcome.port).toBe('discrepancy');
    expect(outcome.outputs.overweightContainers).toEqual([
      {
        containerNo: 'MSKU1234565',
        declaredKg: 20000,
        comparedKg: 21500,
        deviationBps: 750,
        direction: 'over',
        rule: 'ont:WeightToleranceRule',
      },
    ]);
    expect(outcome.outputs.underweightContainers).toMatchObject([
      { containerNo: 'CSQU3054383', deviationBps: 1111 },
    ]);
    expect(outcome.outputs.withinToleranceContainers).toMatchObject([
      { containerNo: 'TGHU7654320', deviationBps: 41 },
    ]);
    expect(outcome.outputs.discrepantContainers).toHaveLength(2);
    expect(outcome.outputs.unmatchedContainers).toEqual([]);
    expect(outcome.explanation).toContain('ont:WeightToleranceRule (tolerancePct=5)');
    expect(outcome.explanation).toContain('2 of 3');
    expect(outcome.explanation).toContain('MSKU1234565 (20000 kg declared, 21500 kg compared, +7.50 %)');
    expect(outcome.explanation).toContain('CSQU3054383 (18000 kg declared, 16000 kg compared, -11.11 %)');
  });

  it('reports a line it cannot read or match instead of guessing or failing', () => {
    const outcome = evaluate({
      declared: [{ containerNo: 'MSKU1234565', declaredKg: 20000 }],
      compared: [
        { containerNo: 'MSKU1234565', comparedKg: 20100 },
        { containerNo: 'MSKU1234565', comparedKg: 29000 },
        { containerNo: 'CSQU3054383', comparedKg: 18000 },
        { containerNo: 'TGHU7654320', comparedKg: 'heavy' },
        { comparedKg: 100 },
        { containerNo: 'HLXU1234561', comparedKg: 20000.5 },
      ],
    });
    expect(outcome.port).toBe('discrepancy');
    expect(outcome.outputs.discrepantContainers).toEqual([]);
    expect(outcome.outputs.unmatchedContainers).toEqual([
      { containerNo: 'MSKU1234565', reason: 'repeated' },
      { containerNo: 'CSQU3054383', reason: 'not_on_booking' },
      { containerNo: 'TGHU7654320', reason: 'unreadable' },
      { containerNo: null, reason: 'unreadable' },
      { containerNo: 'HLXU1234561', reason: 'unreadable' },
    ]);
  });

  it('reads the weights from the fields the step names', () => {
    const outcome = evaluate({
      declared: [{ containerNo: 'MSKU1234565', grossWeightKg: 20000 }],
      compared: [{ containerNo: 'MSKU1234565', grossKg: 21500 }],
      declaredWeightField: 'grossWeightKg',
      comparedWeightField: 'grossKg',
    });
    expect(outcome.outputs.overweightContainers).toMatchObject([{ declaredKg: 20000, comparedKg: 21500 }]);
  });

  it('refuses a booking it cannot trust, and parameters that are missing or not whole numbers', () => {
    for (const declared of [
      [{ containerNo: 'MSKU1234565' }],
      [{ containerNo: 'MSKU1234565', declaredKg: 0 }],
      [{ containerNo: 'MSKU1234565', declaredKg: 20000.5 }],
      [{ declaredKg: 20000 }],
      [
        { containerNo: 'MSKU1234565', declaredKg: 20000 },
        { containerNo: 'MSKU1234565', declaredKg: 21000 },
      ],
    ]) {
      expect(validation(() => evaluate({ declared, compared: [] })).code).toBe('validation');
    }
    expect(validation(() => evaluate({ compared: [] })).code).toBe('validation');
    for (const parameters of [
      undefined,
      {},
      { tolerancePct: 5.5 },
      { tolerancePct: -1 },
      { tolerancePct: '5' },
    ]) {
      expect(rule('ont:WeightToleranceRule').checkParameters(parameters)).toBeTypeOf('string');
      expect(validation(() => rule('ont:WeightToleranceRule').evaluate(parameters, one(20000))).code).toBe(
        'validation',
      );
    }
    expect(rule('ont:WeightToleranceRule').checkParameters({ tolerancePct: 5 })).toBeUndefined();
  });
});

describe('ont:ReweighFeeRule', () => {
  const evaluate = (input: JsonObject) => rule(FEE.iri).evaluate(FEE.parameters, input);
  const booking = {
    declared: [
      { containerNo: 'MSKU1234565', declaredKg: 20000 },
      { containerNo: 'CSQU3054383', declaredKg: 18000 },
      { containerNo: 'TGHU7654320', declaredKg: 24000 },
    ],
    compared: [
      { containerNo: 'MSKU1234565', comparedKg: 21500 },
      { containerNo: 'CSQU3054383', comparedKg: 16000 },
      { containerNo: 'TGHU7654320', comparedKg: 24100 },
    ],
  };

  it('takes the amount, currency and charge type from the parameters, in minor units', () => {
    const outcome = evaluate(booking);
    expect(outcome.port).toBe('discrepancy');
    expect(outcome.outputs).toMatchObject({
      reweighFeeMinor: 18000,
      reweighFeeCurrency: 'EUR',
      reweighFeeChargeType: 'REWEIGH',
      totalFeeMinor: 36000,
      alreadyChargedContainers: [],
    });
    expect(outcome.outputs.feeContainers).toMatchObject([
      { containerNo: 'MSKU1234565', amountMinor: 18000, currency: 'EUR', chargeType: 'REWEIGH' },
      { containerNo: 'CSQU3054383', amountMinor: 18000, currency: 'EUR', chargeType: 'REWEIGH' },
    ]);
    expect(outcome.explanation).toContain(
      'ont:ReweighFeeRule (thresholdPct=5, feeAmountMinor=18000, feeCurrency=EUR, feeChargeType=REWEIGH)',
    );
    expect(outcome.explanation).toContain('180.00 EUR');
  });

  it('is due once per container per shipment: a container already charged owes nothing more', () => {
    const outcome = evaluate({
      ...booking,
      charges: [
        { containerNo: 'MSKU1234565', chargeType: 'REWEIGH', amountMinor: 18000, voidedAt: null },
        {
          containerNo: 'CSQU3054383',
          chargeType: 'REWEIGH',
          amountMinor: 18000,
          voidedAt: '2026-11-02T10:00:00.000Z',
        },
        { containerNo: 'CSQU3054383', chargeType: 'DEMURRAGE', amountMinor: 9000 },
      ],
    });
    expect(outcome.outputs.feeContainers).toMatchObject([{ containerNo: 'CSQU3054383' }]);
    expect(outcome.outputs.alreadyChargedContainers).toEqual(['MSKU1234565']);
    expect(outcome.outputs.totalFeeMinor).toBe(18000);
  });

  describe('the generation of each fee: how many charges of its type on its container were voided', () => {
    const voided = (containerNo: string, chargeType = 'REWEIGH') => ({
      containerNo,
      chargeType,
      amountMinor: 18000,
      status: 'VOID',
      voidedAt: '2026-11-02T10:00:00.000Z',
    });
    const generations = (charges: JsonObject[]) =>
      Object.fromEntries(
        (evaluate({ ...booking, charges }).outputs.feeContainers as JsonObject[]).map((fee) => [
          fee.containerNo,
          fee.priorVoidedCharges,
        ]),
      );

    it('is 0 for a fee never posted before', () => {
      expect(generations([])).toEqual({ MSKU1234565: 0, CSQU3054383: 0 });
    });

    it('counts every voided charge of the fee type on that container, and nothing else', () => {
      expect(
        generations([
          voided('MSKU1234565'),
          voided('MSKU1234565'),
          // A charge reset by a rehearsal is voided too, never deleted: it counts the same way.
          voided('CSQU3054383'),
          voided('CSQU3054383', 'DEMURRAGE'),
          voided('TGHU7654320'),
        ]),
      ).toEqual({ MSKU1234565: 2, CSQU3054383: 1 });
    });

    it('does not count a charge that was not voided: that container owes nothing and has no fee', () => {
      const outcome = evaluate({
        ...booking,
        charges: [
          voided('MSKU1234565'),
          { containerNo: 'MSKU1234565', chargeType: 'REWEIGH', amountMinor: 18000, voidedAt: null },
          { containerNo: 'CSQU3054383', chargeType: 'REWEIGH', amountMinor: 18000 },
        ],
      });
      expect(outcome.outputs.feeContainers).toEqual([]);
      expect(outcome.outputs.alreadyChargedContainers).toEqual(['MSKU1234565', 'CSQU3054383']);
    });

    it('goes up by one with each void, so a post, a void and a post again never repeat a key', () => {
      const history: JsonObject[] = [];
      const seen: unknown[] = [];
      for (let round = 0; round < 3; round += 1) {
        seen.push(generations(history).MSKU1234565);
        history.push(voided('MSKU1234565'));
      }
      expect(seen).toEqual([0, 1, 2]);
    });
  });

  it('charges a repeated line of the document once', () => {
    const outcome = evaluate({
      declared: [{ containerNo: 'MSKU1234565', declaredKg: 20000 }],
      compared: [
        { containerNo: 'MSKU1234565', comparedKg: 21500 },
        { containerNo: 'MSKU1234565', comparedKg: 21500 },
      ],
    });
    expect(outcome.outputs.feeContainers).toHaveLength(1);
    expect(outcome.outputs.totalFeeMinor).toBe(18000);
  });

  it('leaves through the pass port when every fee was already charged or none is due', () => {
    expect(evaluate(one(21000)).port).toBe('clean');
    expect(evaluate(one(21000)).outputs.totalFeeMinor).toBe(0);
    const charged = evaluate({
      ...one(21500),
      charges: [{ containerNo: 'MSKU1234565', chargeType: 'REWEIGH' }],
    });
    expect(charged.port).toBe('clean');
    expect(charged.outputs.feeContainers).toEqual([]);
  });

  it('refuses a fee that is not a positive whole number of minor units or has no currency', () => {
    const check = (parameters: JsonObject) => rule(FEE.iri).checkParameters(parameters);
    expect(check(FEE.parameters)).toBeUndefined();
    expect(check({ ...FEE.parameters, feeAmountMinor: 180.5 })).toContain('feeAmountMinor');
    expect(check({ ...FEE.parameters, feeAmountMinor: 0 })).toContain('feeAmountMinor');
    expect(check({ ...FEE.parameters, feeCurrency: 'euro' })).toContain('feeCurrency');
    expect(check({ thresholdPct: 5 })).toBeTypeOf('string');
  });
});

describe('ont:WeightCorrectionLimitRule', () => {
  const evaluate = (input: JsonObject) => rule(LIMIT.iri).evaluate(LIMIT.parameters, input);

  it('needs no approval up to and including the limit, and approval one kilogram beyond', () => {
    expect(evaluate(one(22000)).port).toBe('withinLimit');
    expect(evaluate(one(18000)).port).toBe('withinLimit');
    expect(evaluate(one(22001)).port).toBe('approvalRequired');
    expect(evaluate(one(17999)).port).toBe('approvalRequired');
  });

  it('lists what can be corrected without approval, what cannot, and leaves out an unchanged weight', () => {
    const outcome = evaluate({
      declared: [
        { containerNo: 'MSKU1234565', declaredKg: 20000 },
        { containerNo: 'CSQU3054383', declaredKg: 18000 },
        { containerNo: 'TGHU7654320', declaredKg: 24000 },
      ],
      compared: [
        { containerNo: 'MSKU1234565', comparedKg: 21500 },
        { containerNo: 'CSQU3054383', comparedKg: 16000 },
        { containerNo: 'TGHU7654320', comparedKg: 24000 },
      ],
    });
    expect(outcome.port).toBe('approvalRequired');
    expect(outcome.outputs.autoCorrectableContainers).toMatchObject([{ containerNo: 'MSKU1234565' }]);
    expect(outcome.outputs.approvalRequiredContainers).toMatchObject([{ containerNo: 'CSQU3054383' }]);
    expect(outcome.explanation).toContain('ont:WeightCorrectionLimitRule (limitPct=10)');
  });
});

describe('ont:Iso6346CheckDigit', () => {
  it('separates valid numbers from invalid ones and says why', () => {
    const outcome = rule(CHECK_DIGIT.iri).evaluate(CHECK_DIGIT.parameters, {
      compared: [
        { containerNo: 'MSKU1234565' },
        { containerNo: 'MSKU1234566' },
        { containerNo: 'msku1234565' },
        { grossKg: 100 },
      ],
    });
    expect(outcome.port).toBe('discrepancy');
    expect(outcome.outputs).toEqual({
      validContainerNumbers: ['MSKU1234565'],
      invalidContainerNumbers: [
        { containerNo: 'MSKU1234566', reason: 'check_digit' },
        { containerNo: 'msku1234565', reason: 'format' },
        { containerNo: null, reason: 'format' },
      ],
    });
    expect(outcome.explanation).toContain('ont:Iso6346CheckDigit (checkAlgorithm=ISO6346-MOD11)');
    expect(outcome.explanation).toContain('MSKU1234566');
  });

  it('passes a list of valid numbers and refuses an algorithm it does not implement', () => {
    const clean = rule(CHECK_DIGIT.iri).evaluate(CHECK_DIGIT.parameters, {
      compared: [{ containerNo: 'CSQU3054383' }],
    });
    expect(clean.port).toBe('clean');
    expect(rule(CHECK_DIGIT.iri).checkParameters({ checkAlgorithm: 'LUHN' })).toBeTypeOf('string');
  });
});

describe('evaluateRuleStep', () => {
  const input: JsonObject = {
    declared: [
      { containerNo: 'MSKU1234565', declaredKg: 20000 },
      { containerNo: 'CSQU3054383', declaredKg: 18000 },
    ],
    compared: [
      { containerNo: 'MSKU1234565', comparedKg: 21500 },
      { containerNo: 'CSQU3054383', comparedKg: 18100 },
    ],
  };

  it('evaluates every rule of the step, merges the outputs and records each evaluation', () => {
    const result = evaluateRuleStep(FREIGHT_RULES, [TOLERANCE, CHECK_DIGIT, FEE], input);
    expect(result.port).toBe('discrepancy');
    expect(Object.keys(result.outputs).sort()).toEqual(
      [
        'alreadyChargedContainers',
        'discrepantContainers',
        'feeContainers',
        'invalidContainerNumbers',
        'overweightContainers',
        'reweighFeeChargeType',
        'reweighFeeCurrency',
        'reweighFeeMinor',
        'totalFeeMinor',
        'underweightContainers',
        'unmatchedContainers',
        'validContainerNumbers',
        'withinToleranceContainers',
      ].sort(),
    );
    expect(result.evaluations.map(({ iri, port, passed }) => ({ iri, port, passed }))).toEqual([
      { iri: 'ont:WeightToleranceRule', port: 'discrepancy', passed: false },
      { iri: 'ont:Iso6346CheckDigit', port: 'clean', passed: true },
      { iri: 'ont:ReweighFeeRule', port: 'discrepancy', passed: false },
    ]);
    expect(result.evaluations[0]?.parameters).toEqual({ tolerancePct: 5 });
    for (const evaluation of result.evaluations) expect(evaluation.explanation).toContain(evaluation.iri);
  });

  it('leaves through the pass port of the first rule when no rule finds anything', () => {
    const clean: JsonObject = { ...one(20100) };
    expect(evaluateRuleStep(FREIGHT_RULES, [TOLERANCE, CHECK_DIGIT, FEE], clean).port).toBe('clean');
    expect(evaluateRuleStep(FREIGHT_RULES, [LIMIT], clean).port).toBe('withinLimit');
  });

  it('is a function of the parameters in the bundle and the input alone', () => {
    const first = evaluateRuleStep(FREIGHT_RULES, [TOLERANCE, FEE], input);
    const second = evaluateRuleStep(FREIGHT_RULES, [TOLERANCE, FEE], structuredClone(input));
    expect(second).toEqual(first);
    const stricter = evaluateRuleStep(
      FREIGHT_RULES,
      [{ ...TOLERANCE, parameters: { tolerancePct: 0 } }],
      input,
    );
    expect(stricter.outputs.discrepantContainers).toHaveLength(2);
  });

  it('ignores a parameter-like value in the input: the threshold cannot come from a model', () => {
    const result = evaluateRuleStep(FREIGHT_RULES, [TOLERANCE], {
      ...input,
      tolerancePct: 50,
      parameters: { tolerancePct: 50 },
    });
    expect(result.port).toBe('discrepancy');
  });

  it('fails fatally on a rule without an implementation, on unusable parameters and on an empty list', () => {
    const unknown = validation(() => evaluateRuleStep(FREIGHT_RULES, [{ iri: 'ont:NoSuchRule' }], input));
    expect(unknown.code).toBe('validation');
    expect(unknown.message).toContain('ont:NoSuchRule');
    const asStepError = toStepError(unknown);
    expect(asStepError).toBeInstanceOf(StepError);
    expect(asStepError.name).toBe('Bosun.Fatal');
    expect(validation(() => evaluateRuleStep(FREIGHT_RULES, [{ iri: TOLERANCE.iri }], input)).code).toBe(
      'validation',
    );
    expect(validation(() => evaluateRuleStep(FREIGHT_RULES, [], input)).code).toBe('validation');
  });

  it('refuses two rules that write the same output', () => {
    expect(
      validation(() => evaluateRuleStep(FREIGHT_RULES, [TOLERANCE, TOLERANCE], input)).message,
    ).toContain('discrepantContainers');
  });
});

describe('the registry', () => {
  it('holds the four rules of the freight pack', () => {
    expect([...FREIGHT_RULES.keys()].sort()).toEqual([
      'ont:Iso6346CheckDigit',
      'ont:ReweighFeeRule',
      'ont:WeightCorrectionLimitRule',
      'ont:WeightToleranceRule',
    ]);
  });

  it('refuses the same IRI twice', () => {
    expect(() => createRuleRegistry([rule(TOLERANCE.iri), rule(TOLERANCE.iri)])).toThrowError(
      /registered twice/,
    );
  });

  it('lists the ports a step with given rules can leave through', () => {
    expect(possiblePorts([rule(TOLERANCE.iri), rule(FEE.iri)])).toEqual(['clean', 'discrepancy']);
    expect(possiblePorts([rule(LIMIT.iri)])).toEqual(['withinLimit', 'approvalRequired']);
    expect(possiblePorts([])).toEqual([]);
  });

  it('says, for each rule, which outputs copy text from which inputs (the Rule of Two check reads it)', () => {
    const declared = ['declared', 'compared', 'charges', 'declaredWeightField', 'comparedWeightField'];
    for (const definition of FREIGHT_RULES.values()) {
      const sources = definition.textSources;
      expect(sources, definition.iri).toBeDefined();
      for (const [output, inputs] of Object.entries(sources ?? {})) {
        expect(definition.outputs, `${definition.iri} ${output}`).toContain(output);
        for (const input of inputs) expect(declared, `${definition.iri} ${output}`).toContain(input);
      }
    }
    // An unmatched line or an invalid number is whatever the compared document held; a matched line is a
    // booking's container, and a valid number is eleven checked characters.
    expect(rule(TOLERANCE.iri).textSources).toMatchObject({
      discrepantContainers: ['declared'],
      unmatchedContainers: ['compared'],
    });
    expect(rule(CHECK_DIGIT.iri).textSources).toEqual({ invalidContainerNumbers: ['compared'] });
    expect(rule(FEE.iri).textSources).toEqual({
      feeContainers: ['declared'],
      alreadyChargedContainers: ['declared'],
    });
  });
});
