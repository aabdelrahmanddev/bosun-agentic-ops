import { describe, expect, it } from 'vitest';
import {
  AgentDefinitionSchema,
  PortRefSchema,
  parsePortRef,
  StepSchema,
  WorkflowSpecSchema,
} from '../src/index.ts';
import { clone, manifestDiscrepancySpec } from './fixtures.ts';

/** The issue paths of a failed parse, as dotted strings. */
function issuePaths(input: unknown): string[] {
  const result = WorkflowSpecSchema.safeParse(input);
  if (result.success) {
    return [];
  }
  return result.error.issues.map((issue) => issue.path.join('.'));
}

describe('WorkflowSpecSchema', () => {
  it('parses the manifest-discrepancy spec', () => {
    const spec = WorkflowSpecSchema.parse(manifestDiscrepancySpec);

    expect(spec.metadata).toMatchObject({ name: 'manifest-discrepancy', version: 1 });
    expect(spec.budget).toEqual({ maxCostUsdCents: 100, deadline: 'PT72H' });
    expect(spec.steps.map((step) => `${step.id}:${step.kind}`)).toEqual([
      'extract:agent',
      'booking:tool',
      'validate:rule',
      'investigate:agent',
      'correct-weight:tool',
      'post-fees:tool',
      'notify-team:tool',
      'notify-customer:tool',
    ]);
  });

  it('applies defaults: an agent without tools has an empty allow-list and no live context', () => {
    const spec = WorkflowSpecSchema.parse(manifestDiscrepancySpec);
    const extractor = spec.agents.find((agent) => agent.name === 'manifest-extractor');

    expect(extractor?.tools).toEqual([]);
    expect(extractor?.liveContext).toBe('none');
  });

  it('round-trips through JSON without change', () => {
    const spec = WorkflowSpecSchema.parse(manifestDiscrepancySpec);
    const again = WorkflowSpecSchema.parse(JSON.parse(JSON.stringify(spec)));

    expect(again).toEqual(spec);
  });

  it('keeps the onDeny approval routing of the fee step', () => {
    const spec = WorkflowSpecSchema.parse(manifestDiscrepancySpec);
    const fees = spec.steps.find((step) => step.id === 'post-fees');

    expect(fees?.kind === 'tool' ? fees.onDeny : undefined).toEqual({
      action: 'approval',
      role: 'ops-approver',
      limitAttr: 'approvalLimitMinor',
      expires: 'PT4H',
      escalateTo: 'finance-approver',
    });
  });

  it('parses a spec that gives an agent a monetary tool: refusing it is the compiler’s job', () => {
    const spec = clone(manifestDiscrepancySpec);
    spec.agents[1]?.tools?.push('tms___postCharge');

    const parsed = WorkflowSpecSchema.parse(spec);

    expect(parsed.agents[1]?.tools).toContain('tms___postCharge');
  });

  it('parses an explicit approval step', () => {
    const step = StepSchema.parse({
      id: 'sign-off',
      kind: 'approval',
      when: 'validate.discrepancy',
      approval: { role: 'ops-approver', expires: 'PT4H' },
    });

    expect(step.kind).toBe('approval');
  });

  it.each([
    [
      'a missing deadline',
      (spec: Record<string, unknown>) => (spec.budget = { maxCostUsdCents: 100 }),
      'budget.deadline',
    ],
    [
      'a budget in dollars with a fraction',
      (spec: Record<string, unknown>) => (spec.budget = { maxCostUsdCents: 1.5, deadline: 'PT72H' }),
      'budget.maxCostUsdCents',
    ],
    ['a wrong apiVersion', (spec: Record<string, unknown>) => (spec.apiVersion = 'bosun/v2'), 'apiVersion'],
    [
      'an ontology without a version',
      (spec: Record<string, unknown>) => (spec.ontology = 'hf-ontology'),
      'ontology',
    ],
    [
      'an unknown trigger type',
      (spec: Record<string, unknown>) => (spec.trigger = { type: 'cron' }),
      'trigger.type',
    ],
    ['no steps', (spec: Record<string, unknown>) => (spec.steps = []), 'steps'],
    ['an unknown top-level key', (spec: Record<string, unknown>) => (spec.owner = 'ben'), ''],
  ])('rejects %s and points at it', (_name, change, path) => {
    const spec: Record<string, unknown> = clone(manifestDiscrepancySpec);
    change(spec);

    expect(issuePaths(spec)).toContain(path);
  });

  it.each([
    ['an unknown step kind', { id: 'x1', kind: 'script' }, 'steps.1.kind'],
    ['a tool name without a target', { id: 'x1', kind: 'tool', tool: 'postCharge' }, 'steps.1.tool'],
    ['a step id with upper case', { id: 'PostFees', kind: 'tool', tool: 'tms___postCharge' }, 'steps.1.id'],
    [
      'a when that is not a port reference',
      { id: 'x1', kind: 'tool', tool: 'tms___getShipment', when: 'validate' },
      'steps.1.when',
    ],
    [
      'a foreach that is not an expression',
      { id: 'x1', kind: 'tool', tool: 'tms___getShipment', foreach: 'items' },
      'steps.1.foreach',
    ],
    [
      'a misspelt option',
      { id: 'x1', kind: 'tool', tool: 'tms___getShipment', onDenied: { action: 'fail' } },
      'steps.1',
    ],
    [
      'an unknown risk class',
      { id: 'x1', kind: 'tool', tool: 'tms___getShipment', risk: 'high' },
      'steps.1.risk',
    ],
    [
      'an unknown idempotency mode',
      { id: 'x1', kind: 'tool', tool: 'tms___postCharge', idempotency: { mode: 'business' } },
      'steps.1.idempotency.mode',
    ],
    [
      'an onDeny approval without an expiry',
      {
        id: 'x1',
        kind: 'tool',
        tool: 'tms___postCharge',
        onDeny: { action: 'approval', role: 'ops-approver' },
      },
      'steps.1.onDeny.expires',
    ],
    [
      'an unknown onDeny action',
      { id: 'x1', kind: 'tool', tool: 'tms___postCharge', onDeny: { action: 'ignore' } },
      'steps.1.onDeny.action',
    ],
    [
      'a time-out that is not a duration',
      { id: 'x1', kind: 'tool', tool: 'tms___getShipment', timeout: '60s' },
      'steps.1.timeout',
    ],
    [
      'a rule step without ports',
      { id: 'x1', kind: 'rule', rules: ['ont:WeightToleranceRule'], ports: [] },
      'steps.1.ports',
    ],
    [
      'a rule that is not an IRI',
      { id: 'x1', kind: 'rule', rules: ['weight tolerance'], ports: ['clean'] },
      'steps.1.rules.0',
    ],
    [
      'an agent reference without a version',
      { id: 'x1', kind: 'agent', agent: 'manifest-extractor' },
      'steps.1.agent',
    ],
    [
      'nine retry attempts',
      { id: 'x1', kind: 'tool', tool: 'tms___getShipment', retry: { maxAttempts: 9 } },
      'steps.1.retry.maxAttempts',
    ],
  ])('rejects %s and points at it', (_name, step, path) => {
    const spec: Record<string, unknown> = clone(manifestDiscrepancySpec);
    spec.steps = [manifestDiscrepancySpec.steps[0], step];

    expect(issuePaths(spec)).toContain(path);
  });
});

describe('AgentDefinitionSchema', () => {
  const agent = manifestDiscrepancySpec.agents[1];

  it('rejects a model id in place of a model role', () => {
    const result = AgentDefinitionSchema.safeParse({ ...agent, modelRole: 'us.anthropic.claude-sonnet-5-5' });

    expect(result.success).toBe(false);
    expect(result.error?.issues[0]?.path).toEqual(['modelRole']);
  });

  it('rejects limits that are not whole numbers', () => {
    const result = AgentDefinitionSchema.safeParse({
      ...agent,
      limits: { maxTurns: 2.5, maxTokens: 1000, maxToolCalls: 1 },
    });

    expect(result.error?.issues[0]?.path).toEqual(['limits', 'maxTurns']);
  });
});

describe('port references', () => {
  it('splits a reference whose step id contains a hyphen', () => {
    expect(parsePortRef(PortRefSchema.parse('post-fees.denied'))).toEqual({
      stepId: 'post-fees',
      port: 'denied',
    });
  });
});
