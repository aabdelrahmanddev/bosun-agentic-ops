import {
  CurrencyCodeSchema,
  type JsonObject,
  JsonObjectSchema,
  type JsonValue,
  type OntologyRule,
  PlatformError,
} from '@bosun/contracts';
import { z } from 'zod';
import { checkContainerNumber } from './iso6346.ts';
import { formatMoney } from './money.ts';

/**
 * The deterministic business-rule engine behind `rule` steps (§6.4: a decision that can be written as a rule
 * over typed data is code, not a model).
 *
 * A rule is identified by its ontology IRI. Its implementation is code in this file; its parameters come
 * from the approved rule element of the pinned ontology version, which the compiler copies into the release
 * bundle. A model never supplies a parameter, and an amount a later step posts comes from here.
 *
 * All arithmetic is on whole numbers: a percentage comparison is cross-multiplied, never divided.
 */

/** What one rule decided. */
export interface RuleOutcome {
  /** The port the rule leaves through: its pass port, or one of its fail ports. */
  readonly port: string;
  /** Named values later steps read as `steps.<id>.<name>`. */
  readonly outputs: JsonObject;
  /** One sentence for the timeline and the audit trail, citing the rule and its parameter values. */
  readonly explanation: string;
}

export interface RuleDefinition {
  readonly iri: string;
  /** The port when the rule finds nothing. */
  readonly passPort: string;
  /** The ports when it finds something. */
  readonly failPorts: readonly string[];
  /** Keys the step input must have. */
  readonly inputs: readonly string[];
  /** Names of the outputs the rule always writes. */
  readonly outputs: readonly string[];
  /**
   * For each output that can carry a string copied from the step input, the input keys it copies from. An
   * output not named here carries only numbers, enumerations, identifiers the rule has validated and the
   * rule's own approved parameters. The compiler's Rule of Two check (§9.3, layer 2) reads this: such an output
   * is as trusted as those inputs. Without it, every output counts as a copy of every input.
   */
  readonly textSources?: Readonly<Record<string, readonly string[]>>;
  /** A sentence saying what is wrong with the parameters, or `undefined` when they are usable. */
  checkParameters(parameters: JsonObject | undefined): string | undefined;
  /** Throws `PlatformError('validation')` when parameters or input do not fit. */
  evaluate(parameters: JsonObject | undefined, input: JsonObject): RuleOutcome;
}

export type RuleRegistry = ReadonlyMap<string, RuleDefinition>;

function describeIssues(error: z.ZodError): string {
  return error.issues.map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`).join('; ');
}

function defineRule<Parameters, Input>(definition: {
  iri: string;
  passPort: string;
  failPorts: readonly string[];
  inputs: readonly string[];
  outputs: readonly string[];
  textSources: Readonly<Record<string, readonly string[]>>;
  parameters: z.ZodType<Parameters>;
  input: z.ZodType<Input>;
  evaluate: (parameters: Parameters, input: Input) => RuleOutcome;
}): RuleDefinition {
  const { iri, passPort, failPorts, inputs, outputs, textSources } = definition;
  return {
    iri,
    passPort,
    failPorts,
    inputs,
    outputs,
    textSources,
    checkParameters(parameters) {
      const parsed = definition.parameters.safeParse(parameters ?? {});
      return parsed.success ? undefined : describeIssues(parsed.error);
    },
    evaluate(parameters, input) {
      const parsedParameters = definition.parameters.safeParse(parameters ?? {});
      if (!parsedParameters.success) {
        throw new PlatformError('validation', `The parameters of ${iri} are not usable.`, {
          details: { rule: iri, problem: describeIssues(parsedParameters.error) },
        });
      }
      const parsedInput = definition.input.safeParse(input);
      if (!parsedInput.success) {
        throw new PlatformError('validation', `The input of ${iri} is not usable.`, {
          details: { rule: iri, problem: describeIssues(parsedInput.error) },
        });
      }
      return definition.evaluate(parsedParameters.data, parsedInput.data);
    },
  };
}

// --- Weights ----------------------------------------------------------------------------------------

const Percent = z.int().min(0).max(1000);
const Kilograms = z.int().positive().max(10_000_000);

/**
 * The input the three weight rules share, so that one `rule` step can evaluate them together.
 *
 * `declared` is the booking, from the system of record: it is trusted and must be well formed. `compared` is
 * what is held against it, typically lines a model extracted from a document: a line that cannot be read or
 * matched is reported, never guessed at and never a crash.
 */
const WeightInputSchema = z.object({
  declared: z.array(JsonObjectSchema),
  compared: z.array(JsonObjectSchema),
  /** The field of a `declared` element that holds its weight in kilograms. */
  declaredWeightField: z.string().min(1).default('declaredKg'),
  /** The field of a `compared` element that holds its weight in kilograms. */
  comparedWeightField: z.string().min(1).default('comparedKg'),
});
type WeightInput = z.infer<typeof WeightInputSchema>;

interface WeightLine {
  readonly containerNo: string;
  readonly declaredKg: number;
  readonly comparedKg: number;
  /** Absolute deviation from the declared weight in hundredths of a percent, rounded down. For display. */
  readonly deviationBps: number;
  readonly direction: 'over' | 'under' | 'equal';
}

interface UnmatchedLine {
  readonly containerNo: string | null;
  readonly reason: 'unreadable' | 'not_on_booking' | 'repeated';
}

interface WeightComparison {
  readonly lines: readonly WeightLine[];
  readonly unmatched: readonly UnmatchedLine[];
}

function compareWeights(rule: string, input: WeightInput): WeightComparison {
  const declared = new Map<string, number>();
  for (const entry of input.declared) {
    const containerNo = z.string().min(1).safeParse(entry.containerNo);
    const weight = Kilograms.safeParse(entry[input.declaredWeightField]);
    if (!containerNo.success || !weight.success || declared.has(containerNo.data)) {
      throw new PlatformError('validation', `The input of ${rule} is not usable.`, {
        details: {
          rule,
          problem: `every "declared" element needs a unique containerNo and a whole number of kilograms in "${input.declaredWeightField}"`,
        },
      });
    }
    declared.set(containerNo.data, weight.data);
  }

  const lines: WeightLine[] = [];
  const unmatched: UnmatchedLine[] = [];
  const seen = new Set<string>();
  for (const entry of input.compared) {
    const containerNo =
      typeof entry.containerNo === 'string' && entry.containerNo !== '' ? entry.containerNo : null;
    const weight = Kilograms.safeParse(entry[input.comparedWeightField]);
    const declaredKg = containerNo === null ? undefined : declared.get(containerNo);
    if (containerNo === null || !weight.success) {
      unmatched.push({ containerNo, reason: 'unreadable' });
    } else if (declaredKg === undefined) {
      unmatched.push({ containerNo, reason: 'not_on_booking' });
    } else if (seen.has(containerNo)) {
      // The first line for a container decides; a repeat is reported so that it is not acted on twice.
      unmatched.push({ containerNo, reason: 'repeated' });
    } else {
      seen.add(containerNo);
      const difference = Math.abs(weight.data - declaredKg);
      lines.push({
        containerNo,
        declaredKg,
        comparedKg: weight.data,
        deviationBps: Math.floor((difference * 10_000) / declaredKg),
        direction: weight.data > declaredKg ? 'over' : weight.data < declaredKg ? 'under' : 'equal',
      });
    }
  }
  return { lines, unmatched };
}

/** "More than `percent` %" of the declared weight, without division: exactly `percent` % is not more. */
function deviatesByMoreThan(line: WeightLine, percent: number): boolean {
  return Math.abs(line.comparedKg - line.declaredKg) * 100 > percent * line.declaredKg;
}

function percentText(bps: number): string {
  return `${Math.floor(bps / 100)}.${String(bps % 100).padStart(2, '0')} %`;
}

function lineText(line: WeightLine): string {
  const sign = line.direction === 'under' ? '-' : '+';
  return `${line.containerNo} (${line.declaredKg} kg declared, ${line.comparedKg} kg compared, ${sign}${percentText(line.deviationBps)})`;
}

function listText(items: readonly string[]): string {
  return items.length === 0 ? 'none' : items.join(', ');
}

function lineOutput(line: WeightLine, rule: string): JsonObject {
  return { ...line, rule };
}

/**
 * A matched line's container number equals one of `declared`, so it carries no more text than `declared` does;
 * an unmatched line's number is whatever `compared` held.
 */
const COPIES_DECLARED = ['declared'] as const;
const COPIES_COMPARED = ['compared'] as const;

const WEIGHT_TOLERANCE = 'ont:WeightToleranceRule';

const weightToleranceRule = defineRule({
  iri: WEIGHT_TOLERANCE,
  passPort: 'clean',
  failPorts: ['discrepancy'],
  inputs: ['declared', 'compared'],
  outputs: [
    'discrepantContainers',
    'overweightContainers',
    'underweightContainers',
    'withinToleranceContainers',
    'unmatchedContainers',
  ],
  textSources: {
    discrepantContainers: COPIES_DECLARED,
    overweightContainers: COPIES_DECLARED,
    underweightContainers: COPIES_DECLARED,
    withinToleranceContainers: COPIES_DECLARED,
    unmatchedContainers: COPIES_COMPARED,
  },
  parameters: z.object({ tolerancePct: Percent }),
  input: WeightInputSchema,
  evaluate: ({ tolerancePct }, input) => {
    const { lines, unmatched } = compareWeights(WEIGHT_TOLERANCE, input);
    const discrepant = lines.filter((line) => deviatesByMoreThan(line, tolerancePct));
    const within = lines.filter((line) => !deviatesByMoreThan(line, tolerancePct));
    const found = discrepant.length > 0 || unmatched.length > 0;
    return {
      port: found ? 'discrepancy' : 'clean',
      outputs: {
        discrepantContainers: discrepant.map((line) => lineOutput(line, WEIGHT_TOLERANCE)),
        overweightContainers: discrepant
          .filter((line) => line.direction === 'over')
          .map((line) => lineOutput(line, WEIGHT_TOLERANCE)),
        underweightContainers: discrepant
          .filter((line) => line.direction === 'under')
          .map((line) => lineOutput(line, WEIGHT_TOLERANCE)),
        withinToleranceContainers: within.map((line) => lineOutput(line, WEIGHT_TOLERANCE)),
        unmatchedContainers: unmatched.map((line) => ({ ...line })),
      },
      explanation:
        `${WEIGHT_TOLERANCE} (tolerancePct=${tolerancePct}): ${discrepant.length} of ${lines.length} compared ` +
        `container(s) deviate from the declared weight by more than ${tolerancePct} %: ` +
        `${listText(discrepant.map(lineText))}. Lines that could not be matched to the booking: ${unmatched.length}.`,
    };
  },
});

const REWEIGH_FEE = 'ont:ReweighFeeRule';

const reweighFeeRule = defineRule({
  iri: REWEIGH_FEE,
  passPort: 'clean',
  failPorts: ['discrepancy'],
  inputs: ['declared', 'compared'],
  outputs: [
    'feeContainers',
    'alreadyChargedContainers',
    'reweighFeeMinor',
    'reweighFeeCurrency',
    'reweighFeeChargeType',
    'totalFeeMinor',
  ],
  textSources: {
    feeContainers: COPIES_DECLARED,
    alreadyChargedContainers: COPIES_DECLARED,
  },
  parameters: z.object({
    thresholdPct: Percent,
    feeAmountMinor: z.int().positive(),
    feeCurrency: CurrencyCodeSchema,
    feeChargeType: z.string().min(1),
  }),
  input: WeightInputSchema.extend({
    /**
     * Charges the shipment already carries, as the system of record lists them. A container that has a
     * charge of the fee's type that was not voided owes nothing more: the fee is due once per container.
     * A charge is never deleted; a voided one stays, with `voidedAt` set.
     */
    charges: z.array(JsonObjectSchema).default([]),
  }),
  evaluate: ({ thresholdPct, feeAmountMinor, feeCurrency, feeChargeType }, input) => {
    const { lines } = compareWeights(REWEIGH_FEE, input);
    const charged = new Set<string>();
    const voidedByContainer = new Map<string, number>();
    for (const charge of input.charges) {
      if (charge.chargeType !== feeChargeType || typeof charge.containerNo !== 'string') continue;
      // One test for both sets, so that every charge of the type is either live or voided, never neither.
      if ((charge.voidedAt ?? null) === null) charged.add(charge.containerNo);
      else voidedByContainer.set(charge.containerNo, (voidedByContainer.get(charge.containerNo) ?? 0) + 1);
    }
    const beyond = lines.filter((line) => deviatesByMoreThan(line, thresholdPct));
    const due = beyond.filter((line) => !charged.has(line.containerNo));
    const already = beyond.filter((line) => charged.has(line.containerNo));
    const totalFeeMinor = due.length * feeAmountMinor;
    if (!Number.isSafeInteger(totalFeeMinor)) {
      throw new PlatformError('validation', `The total fee of ${REWEIGH_FEE} is out of range.`);
    }
    const fee = formatMoney({ amountMinor: feeAmountMinor, currency: feeCurrency });
    return {
      port: due.length > 0 ? 'discrepancy' : 'clean',
      outputs: {
        feeContainers: due.map((line) => ({
          ...lineOutput(line, REWEIGH_FEE),
          amountMinor: feeAmountMinor,
          currency: feeCurrency,
          chargeType: feeChargeType,
          /**
           * The generation of the fee: how many charges of its type on this container were voided before. A
           * posting step puts it in its business key, so that a fee a compensation voided can be posted again
           * under a new key, while two runs that see the same charges still derive one key and post once.
           */
          priorVoidedCharges: voidedByContainer.get(line.containerNo) ?? 0,
        })),
        alreadyChargedContainers: already.map((line) => line.containerNo),
        reweighFeeMinor: feeAmountMinor,
        reweighFeeCurrency: feeCurrency,
        reweighFeeChargeType: feeChargeType,
        totalFeeMinor,
      },
      explanation:
        `${REWEIGH_FEE} (thresholdPct=${thresholdPct}, feeAmountMinor=${feeAmountMinor}, feeCurrency=${feeCurrency}, ` +
        `feeChargeType=${feeChargeType}): a fee of ${fee} is due once for each of ${due.length} container(s) that ` +
        `deviate by more than ${thresholdPct} %: ${listText(due.map(lineText))}. ` +
        `Already charged on this shipment: ${listText(already.map((line) => line.containerNo))}.`,
    };
  },
});

const WEIGHT_CORRECTION_LIMIT = 'ont:WeightCorrectionLimitRule';

const weightCorrectionLimitRule = defineRule({
  iri: WEIGHT_CORRECTION_LIMIT,
  passPort: 'withinLimit',
  failPorts: ['approvalRequired'],
  inputs: ['declared', 'compared'],
  outputs: ['autoCorrectableContainers', 'approvalRequiredContainers'],
  textSources: {
    autoCorrectableContainers: COPIES_DECLARED,
    approvalRequiredContainers: COPIES_DECLARED,
  },
  parameters: z.object({ limitPct: Percent }),
  input: WeightInputSchema,
  evaluate: ({ limitPct }, input) => {
    const { lines } = compareWeights(WEIGHT_CORRECTION_LIMIT, input);
    const changed = lines.filter((line) => line.direction !== 'equal');
    // "Up to" includes the limit itself: exactly `limitPct` % needs no approval.
    const needsApproval = changed.filter((line) => deviatesByMoreThan(line, limitPct));
    const automatic = changed.filter((line) => !deviatesByMoreThan(line, limitPct));
    return {
      port: needsApproval.length > 0 ? 'approvalRequired' : 'withinLimit',
      outputs: {
        autoCorrectableContainers: automatic.map((line) => lineOutput(line, WEIGHT_CORRECTION_LIMIT)),
        approvalRequiredContainers: needsApproval.map((line) => lineOutput(line, WEIGHT_CORRECTION_LIMIT)),
      },
      explanation:
        `${WEIGHT_CORRECTION_LIMIT} (limitPct=${limitPct}): ${automatic.length} correction(s) deviate by no more ` +
        `than ${limitPct} % and need no approval; ${needsApproval.length} deviate by more and need approval: ` +
        `${listText(needsApproval.map(lineText))}.`,
    };
  },
});

// --- Container numbers ------------------------------------------------------------------------------

const ISO6346 = 'ont:Iso6346CheckDigit';
const ISO6346_ALGORITHM = 'ISO6346-MOD11';

const iso6346Rule = defineRule({
  iri: ISO6346,
  passPort: 'clean',
  failPorts: ['discrepancy'],
  inputs: ['compared'],
  outputs: ['validContainerNumbers', 'invalidContainerNumbers'],
  // A valid number is four letters, seven digits and a correct check digit: it cannot carry an instruction.
  textSources: { invalidContainerNumbers: COPIES_COMPARED },
  parameters: z.object({ checkAlgorithm: z.literal(ISO6346_ALGORITHM) }),
  input: z.object({ compared: z.array(JsonObjectSchema) }),
  evaluate: ({ checkAlgorithm }, input) => {
    const valid: string[] = [];
    const invalid: JsonObject[] = [];
    for (const entry of input.compared) {
      const containerNo: JsonValue = entry.containerNo ?? null;
      const check =
        typeof containerNo === 'string'
          ? checkContainerNumber(containerNo)
          : ({ valid: false, reason: 'format' } as const);
      if (check.valid && typeof containerNo === 'string') valid.push(containerNo);
      else if (!check.valid)
        invalid.push({
          containerNo: typeof containerNo === 'string' ? containerNo : null,
          reason: check.reason,
        });
    }
    return {
      port: invalid.length > 0 ? 'discrepancy' : 'clean',
      outputs: { validContainerNumbers: valid, invalidContainerNumbers: invalid },
      explanation:
        `${ISO6346} (checkAlgorithm=${checkAlgorithm}): ${valid.length} container number(s) have a valid check ` +
        `digit; ${invalid.length} do not: ${listText(invalid.map((entry) => String(entry.containerNo)))}.`,
    };
  },
});

// --- Registry ---------------------------------------------------------------------------------------

export function createRuleRegistry(definitions: readonly RuleDefinition[]): RuleRegistry {
  const registry = new Map<string, RuleDefinition>();
  for (const definition of definitions) {
    if (registry.has(definition.iri)) {
      throw new PlatformError('internal', `The rule ${definition.iri} is registered twice.`);
    }
    registry.set(definition.iri, definition);
  }
  return registry;
}

/** The rules of the freight pack. */
export const FREIGHT_RULES: RuleRegistry = createRuleRegistry([
  weightToleranceRule,
  iso6346Rule,
  reweighFeeRule,
  weightCorrectionLimitRule,
]);

/** Every port a rule step with these rules can leave through. */
export function possiblePorts(definitions: readonly RuleDefinition[]): readonly string[] {
  const [first] = definitions;
  if (first === undefined) return [];
  return [...new Set([first.passPort, ...definitions.flatMap((definition) => definition.failPorts)])];
}

export interface RuleEvaluation {
  readonly iri: string;
  readonly port: string;
  readonly passed: boolean;
  readonly parameters: JsonObject;
  readonly explanation: string;
}

export interface RuleStepResult {
  /** The port of the first rule, in the order listed, that found something; else the first rule's pass port. */
  readonly port: string;
  /** The outputs of every rule, merged. The compiler refuses a step whose rules share an output name. */
  readonly outputs: JsonObject;
  readonly evaluations: readonly RuleEvaluation[];
}

/**
 * Evaluates the rules of one `rule` step. `rules` are the rule elements the compiler wrote into the bundle,
 * in evaluation order. Every rule is evaluated, so the explanation is complete whichever port is taken.
 *
 * An IRI without an implementation is fatal here; the compiler reports it first as a compile issue.
 */
export function evaluateRuleStep(
  registry: RuleRegistry,
  rules: readonly Pick<OntologyRule, 'iri' | 'parameters'>[],
  input: JsonObject,
): RuleStepResult {
  const evaluations: RuleEvaluation[] = [];
  const outputs: JsonObject = {};
  let passPort: string | undefined;
  let failPort: string | undefined;
  for (const rule of rules) {
    const definition = registry.get(rule.iri);
    if (definition === undefined) {
      throw new PlatformError('validation', `No implementation is registered for the rule ${rule.iri}.`, {
        details: { rule: rule.iri },
      });
    }
    const outcome = definition.evaluate(rule.parameters, input);
    const passed = outcome.port === definition.passPort;
    passPort ??= definition.passPort;
    if (!passed) failPort ??= outcome.port;
    for (const name of Object.keys(outcome.outputs)) {
      const value = outcome.outputs[name];
      if (Object.hasOwn(outputs, name)) {
        throw new PlatformError('validation', `Two rules of one step both write the output "${name}".`, {
          details: { rule: rule.iri, output: name },
        });
      }
      if (value !== undefined) outputs[name] = value;
    }
    evaluations.push({
      iri: rule.iri,
      port: outcome.port,
      passed,
      parameters: rule.parameters ?? {},
      explanation: outcome.explanation,
    });
  }
  const port = failPort ?? passPort;
  if (port === undefined) throw new PlatformError('validation', 'A rule step needs at least one rule.');
  return { port, outputs, evaluations };
}
