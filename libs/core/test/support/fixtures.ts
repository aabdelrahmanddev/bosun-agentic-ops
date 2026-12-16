import {
  type CompileIssue,
  ConnectionIdSchema,
  type ContextPack,
  ContextPackSchema,
  DEMO_TOOL_CATALOGUE,
  findTool,
  McpToolNameSchema,
  type ModelBinding,
  type ModelRole,
  type ReleaseBundle,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  type ToolDescriptor,
  UserIdSchema,
} from '@bosun/contracts';
import { type CompileInput, compileWorkflow, type PackPolicy } from '../../src/index.ts';

/**
 * Test data for `@bosun/core`: the manifest-discrepancy workflow of the design (§6.2, §13) with everything
 * the compiler needs around it. The spec follows the one in the contracts' tests and adds what the rule
 * engine reads: the input of the `validate` step and the re-weigh fee rule.
 */

export function clone<T>(value: T): T {
  return structuredClone(value);
}

export const TENANT = TenantIdSchema.parse('hanse');
export const OTHER_TENANT = TenantIdSchema.parse('northwind');
export const RUN_ID = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EH');
export const OTHER_RUN_ID = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EJ');
export const CONNECTION_ID = ConnectionIdSchema.parse('con_01JF4ZKF0W2T4Y6A8C0E3G5J7M');
export const POST_FEES = StepIdSchema.parse('post-fees');
export const CORRECT_WEIGHT = StepIdSchema.parse('correct-weight');
export const ISSUER = 'bosun-dev';
export const ANNA = UserIdSchema.parse('user-anna');
export const BEN = UserIdSchema.parse('user-ben');
export const CARLA = UserIdSchema.parse('user-carla');

export function tool(name: string): ToolDescriptor {
  const found = findTool(DEMO_TOOL_CATALOGUE, McpToolNameSchema.parse(name));
  if (found === undefined) throw new Error(`no tool ${name} in the demo catalogue`);
  return found;
}

export const manifestDiscrepancySpec = {
  apiVersion: 'bosun/v1',
  kind: 'Workflow',
  metadata: {
    name: 'manifest-discrepancy',
    version: 1,
    description: 'Compare a carrier manifest with the booking and handle weight discrepancies.',
  },
  ontology: 'hf-ontology@12',
  persona: 'svc-ocean-import',
  budget: { maxCostUsdCents: 100, deadline: 'PT72H' },
  trigger: { type: 'webhook', schema: 'manifest-received.json' },
  agents: [
    {
      name: 'manifest-extractor',
      version: 1,
      sop: 'sops/manifest-extractor.md',
      modelRole: 'extract',
      outputSchema: {
        type: 'object',
        required: ['shipmentRef', 'containers'],
        additionalProperties: false,
        properties: {
          shipmentRef: { type: 'string' },
          containers: {
            type: 'array',
            items: {
              type: 'object',
              required: ['containerNo', 'grossKg'],
              properties: { containerNo: { type: 'string' }, grossKg: { type: 'integer' } },
            },
          },
        },
      },
      limits: { maxTurns: 1, maxTokens: 8000, maxToolCalls: 0 },
    },
    {
      name: 'discrepancy-investigator',
      version: 1,
      sop: 'sops/discrepancy-investigator.md',
      modelRole: 'agent',
      tools: ['tms___getShipment', 'tms___listContainerEvents', 'tms___createException'],
      outputSchema: {
        type: 'object',
        required: ['cause', 'evidence', 'customerNote'],
        additionalProperties: false,
        properties: {
          cause: { type: 'string' },
          evidence: { type: 'array', items: { type: 'string' } },
          customerNote: { type: 'string' },
        },
      },
      limits: { maxTurns: 12, maxTokens: 60000, maxToolCalls: 10 },
      liveContext: 'optional',
    },
  ],
  steps: [
    {
      id: 'extract',
      kind: 'agent',
      agent: 'manifest-extractor@1',
      input: { documentRef: '{{trigger.documentRef}}' },
      timeout: 'PT60S',
    },
    {
      id: 'booking',
      kind: 'tool',
      tool: 'tms___getShipment',
      risk: 'read',
      input: { reference: '{{steps.extract.shipmentRef}}' },
      retry: { maxAttempts: 4, backoff: { intervalSeconds: 2, rate: 2, maxDelaySeconds: 60 } },
    },
    {
      id: 'validate',
      kind: 'rule',
      rules: ['ont:WeightToleranceRule', 'ont:Iso6346CheckDigit', 'ont:ReweighFeeRule'],
      ports: ['clean', 'discrepancy'],
      input: {
        declared: '{{steps.booking.containers}}',
        compared: '{{steps.extract.containers}}',
        comparedWeightField: 'grossKg',
        charges: '{{steps.booking.charges}}',
      },
    },
    {
      id: 'investigate',
      kind: 'agent',
      when: 'validate.discrepancy',
      agent: 'discrepancy-investigator@1',
      // Typed fields only: the investigator holds a write, so it reads nothing a model extracted (Rule of Two).
      input: {
        reference: '{{steps.booking.reference}}',
        discrepancies: '{{steps.validate.discrepantContainers}}',
      },
    },
    {
      id: 'correct-weight',
      kind: 'tool',
      when: 'validate.discrepancy',
      foreach: '{{steps.validate.overweightContainers}}',
      tool: 'tms___correctWeight',
      risk: 'write',
      input: {
        reference: '{{steps.extract.shipmentRef}}',
        containerNo: '{{item.containerNo}}',
        declaredKg: '{{item.declaredKg}}',
        correctedKg: '{{item.comparedKg}}',
      },
      idempotency: { mode: 'lookup', key: ['reference', 'containerNo', 'correctedKg'] },
      compensate: {
        tool: 'tms___correctWeight',
        input: {
          reference: '{{steps.extract.shipmentRef}}',
          containerNo: '{{item.containerNo}}',
          declaredKg: '{{item.comparedKg}}',
          correctedKg: '{{item.declaredKg}}',
        },
      },
      onDeny: { action: 'approval', role: 'ops-approver', expires: 'PT4H' },
    },
    {
      id: 'post-fees',
      kind: 'tool',
      when: 'validate.discrepancy',
      foreach: '{{steps.validate.feeContainers}}',
      tool: 'tms___postCharge',
      risk: 'monetary',
      input: {
        reference: '{{steps.extract.shipmentRef}}',
        containerNo: '{{item.containerNo}}',
        chargeType: 'REWEIGH_FEE',
        amountMinor: '{{steps.validate.reweighFeeMinor}}',
        currency: 'EUR',
      },
      idempotency: { mode: 'native', key: ['reference', 'containerNo', 'chargeType'] },
      compensate: {
        tool: 'tms___voidCharge',
        input: { chargeId: '{{result.chargeId}}', reason: 'Run failed after the charge was posted' },
      },
      onDeny: {
        action: 'approval',
        role: 'ops-approver',
        limitAttr: 'approvalLimitMinor',
        expires: 'PT4H',
        escalateTo: 'finance-approver',
      },
    },
    {
      id: 'notify-team',
      kind: 'tool',
      when: 'validate.discrepancy',
      tool: 'slack___postMessage',
      risk: 'external',
      input: {
        channel: 'ocean-import',
        text: 'Weight discrepancy handled for {{steps.extract.shipmentRef}}',
      },
      idempotency: { mode: 'none' },
      compensate: 'none',
    },
    {
      id: 'notify-customer',
      kind: 'tool',
      when: 'validate.discrepancy',
      tool: 'mail___sendEmail',
      risk: 'external',
      input: {
        to: '{{steps.booking.coordinatorEmail}}',
        subject: 'Weight correction on {{steps.extract.shipmentRef}}',
        body: '{{steps.investigate.customerNote}}',
      },
      idempotency: { mode: 'none' },
      compensate: 'none',
    },
  ],
  evaluation: { suite: 'evals/manifest-discrepancy/smoke', thresholds: { taskPassPct: 90 } },
};

/** A spec document a test may bend into any shape, valid or not. */
export interface LooseSpec {
  [key: string]: unknown;
  budget: { maxCostUsdCents: number; deadline: string };
  agents: Record<string, unknown>[];
  steps: Record<string, unknown>[];
}

/** A copy of the manifest-discrepancy spec that a test may change. */
export function specCopy(): LooseSpec {
  return structuredClone(manifestDiscrepancySpec);
}

export function stepOf(spec: LooseSpec, id: string): Record<string, unknown> {
  const found = spec.steps.find((step) => step.id === id);
  if (found === undefined) throw new Error(`the spec has no step ${id}`);
  return found;
}

export function agentOf(spec: LooseSpec, name: string): Record<string, unknown> {
  const found = spec.agents.find((agent) => agent.name === name);
  if (found === undefined) throw new Error(`the spec has no agent ${name}`);
  return found;
}

/** Model bindings as a stage config holds them. The ids are placeholders, not real model ids. */
export const models: Record<ModelRole, ModelBinding> = {
  extract: { modelId: 'model-small', fallbackModelId: 'model-large' },
  agent: { modelId: 'model-large', fallbackModelId: 'model-small' },
};

export const sops: Record<string, string> = {
  'sops/manifest-extractor.md':
    '# Manifest extractor\n\nYou MUST return every container line of the manifest.',
  'sops/discrepancy-investigator.md':
    '# Discrepancy investigator\n\nYou MUST cite an event for every cause you name. You MUST NOT post charges.',
};

const review = { state: 'approved', reviewedBy: 'user-expert', reviewedAt: '2026-12-01T09:00:00.000Z' };
const rule = (iri: string, statement: string, parameters: Record<string, unknown>) => ({
  iri,
  kind: 'rule',
  label: iri.slice(4),
  layer: 'core',
  provenance: { document: 'freight-pack/weights.md', sentence: statement },
  review,
  statement,
  appliesTo: ['ont:Container'],
  parameters,
});

export const contextPack: ContextPack = ContextPackSchema.parse({
  ontologyVersion: 'hf-ontology@12',
  elements: [
    {
      iri: 'ont:Container',
      kind: 'entity',
      label: 'Container',
      layer: 'core',
      provenance: { document: 'freight-pack/entities.md', sentence: 'A container carries cargo.' },
      review,
    },
    rule('ont:WeightToleranceRule', 'A weight that differs by more than 5 % is a discrepancy.', {
      tolerancePct: 5,
    }),
    rule('ont:Iso6346CheckDigit', 'A container number carries an ISO 6346 check digit.', {
      checkAlgorithm: 'ISO6346-MOD11',
    }),
    rule('ont:ReweighFeeRule', 'A re-weigh fee of EUR 180 is due once per container beyond 5 %.', {
      thresholdPct: 5,
      feeAmountMinor: 18000,
      feeCurrency: 'EUR',
      feeChargeType: 'REWEIGH_FEE',
      oncePer: ['shipment', 'container'],
    }),
    rule('ont:WeightCorrectionLimitRule', 'A correction of up to 10 % needs no approval.', { limitPct: 10 }),
  ],
  glossary: [{ term: 'VGM', definition: 'Verified gross mass of a packed container.' }],
  toolMappings: [
    { tool: 'tms___getShipment', entities: ['ont:Container'] },
    { tool: 'tms___postCharge', entities: ['ont:Container'] },
  ],
});

export const packPolicies: PackPolicy[] = [
  {
    name: 'permit_reads',
    language: 'cedar',
    text: 'permit(principal, action, resource) when { context.read };',
    tools: [
      McpToolNameSchema.parse('tms___getShipment'),
      McpToolNameSchema.parse('tms___listContainerEvents'),
      McpToolNameSchema.parse('tms___findChange'),
    ],
  },
  {
    name: 'permit_create_exception',
    language: 'cedar',
    text: 'permit(principal, action, resource) when { context.exception };',
    tools: [McpToolNameSchema.parse('tms___createException')],
  },
  {
    name: 'permit_correct_weight_step',
    language: 'cedar',
    text: 'permit(principal, action, resource) when { context.withinTenPercent };',
    tools: [McpToolNameSchema.parse('tms___correctWeight')],
  },
  {
    name: 'variant_run_fee_limit_50000',
    language: 'dogwood',
    text: 'permit(principal, action, resource) when { context.sessionTotal <= 50000 };',
    tools: [McpToolNameSchema.parse('tms___postCharge')],
  },
  {
    name: 'permit_void_charge',
    language: 'cedar',
    text: 'permit(principal, action, resource) when { context.void };',
    tools: [McpToolNameSchema.parse('tms___voidCharge')],
  },
  {
    name: 'permit_notify',
    language: 'cedar',
    text: 'permit(principal, action, resource) when { context.notify };',
    tools: [McpToolNameSchema.parse('slack___postMessage'), McpToolNameSchema.parse('mail___sendEmail')],
  },
  {
    // About a tool this workflow never calls: must not become a candidate.
    name: 'baseline_cancel_shipment',
    language: 'cedar',
    text: 'forbid(principal, action, resource);',
    tools: [McpToolNameSchema.parse('tms___cancelShipment')],
  },
];

export function compileInput(spec: unknown = manifestDiscrepancySpec): CompileInput {
  return {
    spec,
    tools: DEMO_TOOL_CATALOGUE,
    sops,
    models,
    contextPack,
    packPolicies,
    durableLimits: { tms___postCharge: { sumMinor: 50000 } },
  };
}

/** Compiles and returns the bundle, or fails the test with the issues. */
export function compiledBundle(spec: unknown = manifestDiscrepancySpec): ReleaseBundle {
  const result = compileWorkflow(compileInput(spec));
  if (!result.ok) throw new Error(`compile failed: ${JSON.stringify(result.issues, null, 2)}`);
  return result.bundle;
}

/** The issues of compiling a changed spec. `change` edits a copy of the manifest-discrepancy spec. */
export function issuesOf(
  change: (spec: LooseSpec) => void,
  input?: Partial<CompileInput>,
): readonly CompileIssue[] {
  const spec = specCopy();
  change(spec);
  return compileWorkflow({ ...compileInput(spec), ...input }).issues;
}

export function codes(issues: readonly CompileIssue[], severity: 'error' | 'warning' = 'error'): string[] {
  return issues.filter((issue) => issue.severity === severity).map((issue) => issue.code);
}
