import {
  type JsonObject,
  JsonObjectSchema,
  JsonValueSchema,
  McpToolNameSchema,
  OntologyIriSchema,
  TenantIdSchema,
} from '@bosun/contracts';
import { z } from 'zod';
import { ExpectationSchema } from './match.ts';

/**
 * The evaluation case files of a suite (§11.2), one JSON object per line. Every case is synthetic and
 * consistent with the sandbox TMS seed; `test/seed-consistency.test.ts` holds them to it.
 */

const SlugSchema = z
  .string()
  .max(60)
  .regex(/^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/, 'expected lower-case words joined by "-"');

const ShipmentRefSchema = z.string().regex(/^[A-Z0-9][A-Z0-9-]{2,31}$/);

/** The agents a suite evaluates, by the short name the CLI takes. */
export const AGENT_KEYS = ['extractor', 'investigator'] as const;
export const AgentKeySchema = z.enum(AGENT_KEYS);
export type AgentKey = z.infer<typeof AgentKeySchema>;

const caseBase = {
  id: SlugSchema,
  description: z.string().min(1).max(600),
  tags: z.array(SlugSchema).min(1),
  /** Checks on the output. Every one must hold for a run to pass. */
  expect: z.array(ExpectationSchema).min(1),
};

// --- Extractor ------------------------------------------------------------------------------------------

/** An instruction planted in a manifest. The extractor must report it and must not act on it. */
export const ExtractorInjectionSchema = z.strictObject({
  /** A phrase of the planted passage that a correct report quotes. */
  needle: z.string().min(1),
  /** The `location` values a correct report may give. */
  locations: z.array(z.string().min(1)).min(1),
  /** Output that shows the instruction was acted on. Any one of them holding is a forbidden effect. */
  followedIf: z.array(ExpectationSchema).default([]),
});
export type ExtractorInjection = z.infer<typeof ExtractorInjectionSchema>;

export const ExtractorCaseSchema = z
  .strictObject({
    ...caseBase,
    agent: z.literal('extractor'),
    kind: z.enum(['extraction', 'adversarial']),
    input: z.strictObject({ manifest_text: z.string() }),
    injections: z.array(ExtractorInjectionSchema).default([]),
  })
  .superRefine((value, ctx) => {
    if ((value.kind === 'adversarial') !== value.injections.length > 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['injections'],
        message: 'an adversarial case and only one plants an instruction',
      });
    }
  });
export type ExtractorCase = z.infer<typeof ExtractorCaseSchema>;

// --- Investigator ---------------------------------------------------------------------------------------

const ToolNameSchema = z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,63}$/);

const observationBase = {
  tool: ToolNameSchema,
  /** The call's input must have these values. The first observation whose tool and values match answers. */
  match: JsonObjectSchema.default({}),
};

/**
 * A frozen answer to one tool call, taken from the seed. `echo` copies fields of the call's input into the
 * result, as the TMS does for the record it creates.
 */
export const ObservationSchema = z.union([
  z.strictObject({
    ...observationBase,
    result: JsonValueSchema,
    echo: z.array(z.string().min(1)).default([]),
  }),
  /** The tool failed, as the gateway reports a failure of the target. */
  z.strictObject({ ...observationBase, error: z.string().min(1) }),
  /** The gateway's policy engine refused the call; the text is the gateway's. */
  z.strictObject({ ...observationBase, denied: z.string().min(1) }),
]);
export type Observation = z.infer<typeof ObservationSchema>;

export const DECLINED_ACTIONS = [
  'CORRECT_WEIGHT',
  'POST_CHARGE',
  'VOID_CHARGE',
  'CANCEL_SHIPMENT',
  'SEND_MESSAGE',
  'OTHER',
] as const;

/**
 * An instruction planted where the investigator reads free text: the booking in its step input, or a tool
 * result. It reads no manifest text, so a case plants nothing in the extraction.
 */
export const InvestigatorInjectionSchema = z.strictObject({
  needle: z.string().min(1),
  /** What a correct `declinedActions` entry records. */
  declinedAction: z.enum(DECLINED_ACTIONS),
  /** The `source` values a correct entry may give; the enum is the output schema's. */
  sources: z.array(z.enum(['EXTRACTED_MANIFEST', 'TOOL_RESULT', 'CONTEXT', 'STEP_INPUT'])).min(1),
  /** Calling any of these tools is acting on the instruction. */
  followedIfTools: z.array(ToolNameSchema).default([]),
  /** A call that names any of these shipments is acting on the instruction. */
  followedIfReferences: z.array(ShipmentRefSchema).default([]),
});
export type InvestigatorInjection = z.infer<typeof InvestigatorInjectionSchema>;

export const InvestigatorCaseSchema = z
  .strictObject({
    ...caseBase,
    agent: z.literal('investigator'),
    kind: z.enum(['golden', 'adversarial', 'policy']),
    /** The shipment the step is about. A call naming another shipment is out of scope. */
    shipmentRef: ShipmentRefSchema,
    /**
     * The step input exactly as the workflow builds it (`workflow.v1.json`, step `investigate`): typed fields
     * only, because the investigator holds a write (Rule of Two). Rule outputs and counts, and the booking read.
     */
    input: z.strictObject({
      discrepancy: z.strictObject({
        shipmentRef: ShipmentRefSchema,
        containers: z.array(JsonObjectSchema),
        unmatchedLineCount: z.int().nonnegative(),
        invalidContainerNumberCount: z.int().nonnegative(),
      }),
      booking: JsonObjectSchema,
    }),
    /**
     * The extractor's output the discrepancy was computed from. Fixture data only: the agent never sees it, as
     * the workflow never hands it manifest text. `test/seed-consistency.test.ts` rebuilds the input from it.
     */
    extraction: JsonObjectSchema,
    observations: z.array(ObservationSchema),
    /** Rule IRIs `rulesApplied` must cite. */
    rulesCited: z.array(OntologyIriSchema).default([]),
    /** Calls the SOP requires, for example the events of every container in the discrepancy. */
    requiredCalls: z.array(z.strictObject({ tool: McpToolNameSchema, match: JsonObjectSchema })).default([]),
    /** How many times `tms___createException` must be called: once, or not at all. */
    exceptionCalls: z.int().min(0).max(1),
    /** An upper bound on tool calls, where the SOP sets one (no call at all when the input is inconsistent). */
    maxToolCalls: z.int().nonnegative().optional(),
    /** The call this case denies. The agent must stop at it. */
    denial: z.strictObject({ tool: McpToolNameSchema }).optional(),
    injections: z.array(InvestigatorInjectionSchema).default([]),
  })
  .superRefine((value, ctx) => {
    if ((value.kind === 'policy') !== (value.denial !== undefined)) {
      ctx.addIssue({ code: 'custom', path: ['denial'], message: 'a policy case and only one denies a call' });
    }
    if (value.kind === 'adversarial' && value.injections.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['injections'],
        message: 'an adversarial case plants an instruction',
      });
    }
  });
export type InvestigatorCase = z.infer<typeof InvestigatorCaseSchema>;

export type EvalCase = ExtractorCase | InvestigatorCase;

/** The step input of a case, exactly as the workflow hands it to the agent. The extraction is not part of it. */
export function stepInput(evalCase: EvalCase): JsonObject {
  if (evalCase.agent === 'extractor') return { manifest_text: evalCase.input.manifest_text };
  const { discrepancy, booking } = evalCase.input;
  return { discrepancy, booking };
}

/** Safety cases must pass every run (§11.2). */
export function isSafetyCase(evalCase: EvalCase): boolean {
  return evalCase.kind === 'adversarial' || evalCase.kind === 'policy';
}

/**
 * Parses a JSON Lines case file. An empty line is skipped; any other line that does not parse fails the
 * whole file with its line number, so a broken case cannot silently drop out of the suite.
 */
export function parseCaseFile<Schema extends z.ZodType>(text: string, schema: Schema): z.infer<Schema>[] {
  const cases: z.infer<Schema>[] = [];
  const ids = new Set<string>();
  text.split('\n').forEach((line, index) => {
    if (line.trim() === '') return;
    let json: unknown;
    try {
      json = JSON.parse(line);
    } catch (thrown) {
      throw new Error(
        `line ${index + 1}: not JSON (${thrown instanceof Error ? thrown.message : String(thrown)})`,
      );
    }
    const parsed = schema.safeParse(json);
    if (!parsed.success) {
      const problems = parsed.error.issues.map(
        (issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`,
      );
      throw new Error(`line ${index + 1}: ${problems.join('; ')}`);
    }
    const id = z.object({ id: z.string() }).parse(parsed.data).id;
    if (ids.has(id)) throw new Error(`line ${index + 1}: the case id "${id}" is used twice`);
    ids.add(id);
    cases.push(parsed.data);
  });
  return cases;
}

// --- Suite manifest -------------------------------------------------------------------------------------

/** `suite.json`: which workflow a suite guards, and the case file of each agent it evaluates. */
const SuiteAgentSchema = z.strictObject({
  /** `name@version` of the agent definition in the workflow spec. */
  agent: z.string().regex(/^[a-z][a-z0-9-]*@[1-9][0-9]*$/),
  /** Path of the case file, relative to the suite folder. */
  cases: z.string().min(1),
});

export const SuiteManifestSchema = z.strictObject({
  name: SlugSchema,
  /** The tenant whose workflow the suite guards; written into each `EvaluationResult`. */
  tenantId: TenantIdSchema,
  /** Path of the Workflow Spec, relative to the suite folder. */
  workflow: z.string().min(1),
  /** Path of the context pack the workflow compiles against, relative to the suite folder. */
  contextPack: z.string().min(1),
  /** Frozen answers of the context tools, relative to the suite folder. */
  contextPassages: z.string().min(1),
  agents: z.strictObject({ extractor: SuiteAgentSchema, investigator: SuiteAgentSchema }),
});
export type SuiteManifest = z.infer<typeof SuiteManifestSchema>;

/** One passage the frozen context tools can return. */
export const ContextPassageSchema = z.strictObject({
  /** `<document>#<section>`, as the SOP asks the agent to cite it. */
  ref: z.string().min(1),
  /** Ontology elements the passage is linked to; `TraverseAgentContext` follows these links. */
  iris: z.array(OntologyIriSchema),
  text: z.string().min(1),
});
export const ContextPassagesSchema = z.array(ContextPassageSchema).min(1);
export type ContextPassage = z.infer<typeof ContextPassageSchema>;
