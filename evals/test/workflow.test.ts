import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import {
  ConnectionIdSchema,
  DEFAULT_PORT,
  DEMO_TOOL_CATALOGUE,
  type ExecutionPlan,
  findTool,
  type JsonObject,
  type JsonValue,
  McpToolNameSchema,
  parsePortRef,
  RunIdSchema,
  StepIdSchema,
  TenantIdSchema,
  WorkflowSpecSchema,
} from '@bosun/contracts';
import {
  buildRunContextInput,
  type CompileInput,
  compileWorkflow,
  evaluateRuleStep,
  FREIGHT_RULES,
  type PackPolicy,
  prepareToolCall,
  resolveForeach,
  resolveInput,
  validateJsonSchema,
  validateWorkflow,
} from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readSops } from '../src/suite.ts';
import { REPO_ROOT, TEST_MODELS, testSuite, WORKFLOW_DIR } from './support/suite.ts';

/**
 * The reference workflow of the demo: it parses, validates without an error against the demo tool catalogue,
 * and compiles to the same bundle every time with the freight pack's policies and the demo's selected variant.
 */

const SPEC_PATH = resolve(WORKFLOW_DIR, 'workflow.v1.json');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const document = readJson(SPEC_PATH);
const spec = WorkflowSpecSchema.parse(document);
const contextPack = testSuite().bundle.agents[0]?.contextPack;

const PackManifest = z.object({
  policies: z.array(
    z.object({ id: z.string(), file: z.string(), kind: z.string(), language: z.enum(['cedar', 'dogwood']) }),
  ),
});
const ACTION = /AgentCore::Action::"([a-z][a-z0-9]{0,23}___[a-z][A-Za-z0-9]{0,47})"/g;

/** The policies the control plane offers the compiler: the pack's permits and the selected variants. */
function packPolicies(selectedVariants: readonly string[]): PackPolicy[] {
  const dir = resolve(REPO_ROOT, 'policies/freight');
  const manifest = PackManifest.parse(readJson(resolve(dir, 'pack.json')));
  return manifest.policies
    .filter(
      (policy) =>
        policy.kind === 'permit' || (policy.kind === 'variant' && selectedVariants.includes(policy.id)),
    )
    .map((policy) => {
      const text = readFileSync(resolve(dir, policy.file), 'utf8');
      const tools = [
        ...new Set([...text.matchAll(ACTION)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]))),
      ]
        .sort()
        .map((name) => McpToolNameSchema.parse(name));
      return { name: policy.id, language: policy.language, text, tools };
    })
    .filter((policy) => policy.tools.length > 0);
}

function compileInput(): CompileInput {
  if (contextPack === undefined) throw new Error('no context pack');
  return {
    spec: document,
    tools: DEMO_TOOL_CATALOGUE,
    sops: readSops(spec, SPEC_PATH),
    models: TEST_MODELS,
    contextPack,
    // The demo selects the EUR 500 per-run fee limit (§13.3, stage 5).
    packPolicies: packPolicies(['variant_run_fee_limit_50000']),
    durableLimits: { tms___postCharge: { sumMinor: 50_000 } },
  };
}

describe('workflows/manifest-discrepancy/workflow.v1.json', () => {
  it('validates with no error against the demo tool catalogue', () => {
    if (contextPack === undefined) throw new Error('no context pack');
    const issues = validateWorkflow(spec, {
      tools: DEMO_TOOL_CATALOGUE,
      sops: readSops(spec, SPEC_PATH),
      contextPack,
    });
    expect(issues.filter((issue) => issue.severity === 'error')).toEqual([]);
  });

  it('compiles deterministically, with a pack policy for every tool it calls', () => {
    const first = compileWorkflow(compileInput());
    const second = compileWorkflow(compileInput());
    if (!first.ok || !second.ok) throw new Error(JSON.stringify(first.issues));
    expect(first.bundle.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second.bundle.bundleHash).toBe(first.bundle.bundleHash);
    expect(first.issues.filter((issue) => issue.code === 'no_policy_for_tool')).toEqual([]);
    expect(first.bundle.manifest.workflow).toBe('manifest-discrepancy@1');
    expect(first.bundle.evaluation.suite).toBe('evals/suites/manifest-discrepancy');
  });

  it('runs the shape of the demo: model steps without write tools, every write idempotent and approvable', () => {
    expect(spec.steps.map((step) => [step.id, step.kind, step.kind === 'tool' ? step.tool : null])).toEqual([
      ['extract', 'agent', null],
      ['iso', 'rule', null],
      ['fetch-booking', 'tool', 'tms___getShipment'],
      ['tolerance', 'rule', null],
      ['investigate', 'agent', null],
      ['fee', 'rule', null],
      ['post-fee', 'tool', 'tms___postCharge'],
      ['measured', 'rule', null],
      ['correct-weight', 'tool', 'tms___correctWeight'],
      ['notify-team', 'tool', 'slack___postMessage'],
      ['notify-customer', 'tool', 'mail___sendEmail'],
    ]);
    const tool = (id: string) => {
      const step = spec.steps.find((candidate) => candidate.id === id);
      if (step?.kind !== 'tool') throw new Error(`${id} is not a tool step`);
      return step;
    };
    expect(tool('correct-weight').idempotency).toEqual({ mode: 'lookup' });
    // A weight corrected to the weighbridge reading stays corrected when a later step fails (D-021).
    expect(tool('correct-weight').compensate).toBe('none');
    // Both weight decisions read the system of record's verified gross mass, never the investigator's proposal.
    for (const id of ['measured', 'fee']) {
      const step = spec.steps.find((candidate) => candidate.id === id);
      expect(step?.kind === 'rule' ? step.input : undefined).toMatchObject({
        compared: '{{steps.fetch-booking.containers}}',
        comparedWeightField: 'vgmKg',
      });
    }
    expect(tool('correct-weight').onDeny).toMatchObject({ action: 'approval', role: 'ops-approver' });
    // The fee's generation is part of the key, so a fee that a compensation voided can be posted again.
    expect(tool('post-fee').idempotency).toEqual({
      mode: 'native',
      key: ['reference', 'containerNo', 'chargeType', 'priorVoidedCharges'],
    });
    expect(tool('post-fee').input).toMatchObject({ priorVoidedCharges: '{{item.priorVoidedCharges}}' });
    expect(tool('post-fee').compensate).toMatchObject({ tool: 'tms___voidCharge' });
    expect(tool('post-fee').onDeny).toMatchObject({
      action: 'approval',
      role: 'ops-approver',
      limitAttr: 'approvalLimitMinor',
    });
    const agents = Object.fromEntries(spec.agents.map((agent) => [agent.name, agent.tools]));
    expect(agents).toEqual({
      'manifest-extractor': [],
      'discrepancy-investigator': [
        'tms___getShipment',
        'tms___listContainerEvents',
        'tms___findChange',
        'tms___createException',
      ],
    });
    // The investigator holds a write, so it reads no manifest text and nothing from the trigger (Rule of Two).
    const investigate = JSON.stringify(spec.steps.find((step) => step.id === 'investigate')?.input);
    expect(investigate).not.toContain('steps.extract');
    expect(investigate).not.toContain('trigger.');
    // The customer is written to only when a fee was due; the team hears of every manifest mismatch.
    expect(tool('notify-customer').when).toBe('fee.discrepancy');
    expect(tool('notify-team').when).toBe('tolerance.discrepancy');
  });

  it('is refused if the manifest extraction is handed back to the investigator (Rule of Two)', () => {
    const changed = structuredClone(document) as { steps: { id: string; input: Record<string, unknown> }[] };
    const investigate = changed.steps.find((step) => step.id === 'investigate');
    if (investigate === undefined) throw new Error('no investigate step');
    investigate.input.extracted_manifest = '{{steps.extract}}';
    const result = compileWorkflow({ ...compileInput(), spec: changed });
    expect(result.ok).toBe(false);
    expect(
      result.issues.filter((issue) => issue.code === 'rule_of_two_violation').map((issue) => issue.path),
    ).toEqual([['steps', 4, 'input', 'extracted_manifest']]);
  });

  it('lets the investigator open one exception per run, a limit the interceptor holds outside the model', () => {
    const compiled = compileWorkflow(compileInput());
    if (!compiled.ok) throw new Error(JSON.stringify(compiled.issues));
    const { bundle } = compiled;
    const binding = (id: string) => bundle.toolBindings.find((candidate) => candidate.stepId === id);
    // The SOP's "exactly once", as a durable limit; its reads are not counted.
    expect(binding('investigate')).toEqual({
      stepId: 'investigate',
      tools: ['tms___createException', 'tms___findChange', 'tms___getShipment', 'tms___listContainerEvents'],
      limits: { tms___createException: { count: 1 } },
    });
    // The deterministic writes keep what the selected variant sets, and nothing more.
    expect(binding('post-fee')?.limits).toEqual({ tms___postCharge: { sumMinor: 50_000 } });
    expect(binding('correct-weight')?.limits).toEqual({});
    expect(compiled.issues.filter((issue) => issue.code === 'agent_write_count_shared')).toEqual([]);
    // The executor signs the step's binding into its run context, which the interceptor checks every write against.
    const claims = buildRunContextInput({
      issuer: 'bosun-test',
      tenantId: TenantIdSchema.parse('hanse'),
      environment: 'test',
      runId: RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EH'),
      stepId: StepIdSchema.parse('investigate'),
      bundle,
      initiator: 'webhook:carrier',
      connections: { tms: ConnectionIdSchema.parse('con_01JF4ZKF0W2T4Y6A8C0E3G5J7M') },
      startedAt: '2026-12-13T08:00:00Z',
      generation: 0,
    });
    expect(claims.limits).toEqual({ tms___createException: { count: 1 } });
  });

  it('carries the SOPs’ output schemas unchanged', () => {
    for (const agent of spec.agents) {
      const file = resolve(REPO_ROOT, 'agents/sops', `${agent.name}.output.schema.json`);
      expect(agent.outputSchema, agent.name).toEqual(readJson(file));
    }
  });

  it('names an evaluation suite that exists', () => {
    expect(existsSync(resolve(REPO_ROOT, spec.evaluation?.suite ?? '', 'suite.json'))).toBe(true);
  });
});

/**
 * The deterministic part of a run, with no model and no gateway: rule steps are evaluated with the bundle's
 * rules, the extraction and the booking read are given, and every other step records the input it would be
 * called with. A step runs when the step its `when` names left through that port, as in the state machine.
 */
interface DryRun {
  readonly ports: ReadonlyMap<string, string>;
  /** The resolved input of each call of each agent or tool step that ran, one per foreach element. */
  readonly calls: ReadonlyMap<string, readonly JsonObject[]>;
}

interface Given {
  readonly booking: JsonObject;
  /** The manifest lines the extractor returns: containerNo and declaredWeightKg. */
  readonly manifest: readonly JsonObject[];
}

function dryRun(plan: ExecutionPlan, given: Given): DryRun {
  const reference = String(given.booking.reference);
  const trigger: JsonObject = {
    carrier: { scac: 'BXFL', name: 'Baltic Express Feeder Line' },
    shipmentRef: reference,
    receivedAt: '2026-12-12T08:00:00Z',
    manifestText: 'Synthetic manifest',
  };
  const extraction: JsonObject = {
    shipmentRef: reference,
    carrier: 'Baltic Express Feeder Line',
    containers: given.manifest.map((line) => ({ sealNo: null, remarks: null, ...line })),
    unknownFields: [],
    suspiciousInstructions: [],
  };
  const outputs: Record<string, JsonValue> = {};
  const ports = new Map<string, string>();
  const calls = new Map<string, JsonObject[]>();
  for (const step of plan.steps) {
    if (step.when !== undefined) {
      const { stepId, port } = parsePortRef(step.when);
      if (ports.get(stepId) !== port) continue;
    }
    const scope = { trigger, steps: outputs };
    const items = step.foreach === undefined ? [undefined] : resolveForeach(step.foreach, scope);
    const inputs = items.map((item) =>
      resolveInput(step.input, item === undefined ? scope : { ...scope, item }),
    );
    let port: string = DEFAULT_PORT;
    if (step.kind === 'rule') {
      const result = evaluateRuleStep(FREIGHT_RULES, step.rules, inputs[0] ?? {});
      outputs[step.id] = result.outputs;
      port = result.port;
    } else if (step.id === 'extract') {
      outputs[step.id] = extraction;
    } else if (step.id === 'fetch-booking') {
      outputs[step.id] = given.booking;
    } else {
      calls.set(step.id, inputs);
    }
    ports.set(step.id, port);
  }
  return { ports, calls };
}

describe('what the reference workflow does with a manifest (dry run of its deterministic steps)', () => {
  const compiled = compileWorkflow(compileInput());
  const plan = compiled.ok ? compiled.bundle.plan : undefined;
  if (plan === undefined) throw new Error('the workflow does not compile');

  const consignee = {
    code: 'BALTIM',
    name: 'Baltic Timber',
    contactEmail: 'coordinator@baltic-timber.example',
  };
  const container = (containerNo: string, declaredKg: number, vgmKg: number | null) => ({
    containerNo,
    isoType: '22G1',
    declaredKg,
    correctedKg: null,
    vgmKg,
    sealNo: null,
  });
  /** The demo shipment of the seed: three containers whose weighbridge readings are 8 % over the booking. */
  const demoBooking = (charges: JsonObject[] = []): JsonObject => ({
    reference: 'HF-SEA-10023',
    consignee,
    containers: [
      container('BXFU8775537', 6400, 6930),
      container('BXFU9651438', 5600, 6050),
      container('BXFU9066937', 6200, 6720),
    ],
    charges,
  });
  const demoManifest = [
    { containerNo: 'BXFU8775537', declaredWeightKg: 6930 },
    { containerNo: 'BXFU9651438', declaredWeightKg: 6050 },
    { containerNo: 'BXFU9066937', declaredWeightKg: 6720 },
  ];
  const textOf = (run: DryRun, id: string, field: string): unknown => run.calls.get(id)?.[0]?.[field];

  it('a manifest the weighbridge contradicts: the team is told, the customer is not written to', () => {
    // As in the seed's HF-SEA-10020: the manifest says 25,990 kg; the booking and the weighbridge agree.
    const run = dryRun(plan, {
      booking: {
        reference: 'HF-SEA-10020',
        consignee,
        containers: [container('NSCU5767815', 22300, 22990), container('NSCU8590467', 22100, 22210)],
        charges: [],
      },
      manifest: [
        { containerNo: 'NSCU5767815', declaredWeightKg: 25990 },
        { containerNo: 'NSCU8590467', declaredWeightKg: 22210 },
      ],
    });
    expect([run.ports.get('tolerance'), run.ports.get('measured'), run.ports.get('fee')]).toEqual([
      'discrepancy',
      'clean',
      'clean',
    ]);
    expect(run.calls.get('post-fee')).toEqual([]);
    expect(run.calls.get('correct-weight')).toEqual([]);
    expect(run.calls.has('notify-customer')).toBe(false);
    expect(textOf(run, 'notify-team', 'text')).toBe(
      'Carrier manifest for HF-SEA-10020 disagrees with the booking: 1 container weight(s) beyond tolerance, ' +
        '0 manifest line(s) not matched to the booking. Against the weighbridge readings: 0 booked weight(s) ' +
        'corrected, 0 container(s) without a usable reading, 0 re-weigh fee(s) of 180.00 EUR posted, ' +
        '0.00 EUR in total.',
    );
  });

  it('a container without a weighbridge reading: nothing is corrected or charged, so no e-mail', () => {
    // "measured" leaves through discrepancy for a missing reading, which is why the e-mail keys on "fee".
    const run = dryRun(plan, {
      booking: {
        reference: 'HF-SEA-10022',
        consignee,
        containers: [container('BXFU5818893', 18600, null)],
        charges: [],
      },
      manifest: [{ containerNo: 'BXFU5818893', declaredWeightKg: 20500 }],
    });
    expect([run.ports.get('measured'), run.ports.get('fee')]).toEqual(['discrepancy', 'clean']);
    expect(run.calls.get('correct-weight')).toEqual([]);
    expect(run.calls.has('notify-customer')).toBe(false);
    expect(textOf(run, 'notify-team', 'text')).toContain(
      '0 booked weight(s) corrected, 1 container(s) without a usable reading, 0 re-weigh fee(s)',
    );
  });

  it('the demo: three weights corrected, three fees, the team and the customer told', () => {
    const run = dryRun(plan, { booking: demoBooking(), manifest: demoManifest });
    expect(run.calls.get('correct-weight')).toHaveLength(3);
    expect(run.calls.get('post-fee')?.map((call) => [call.containerNo, call.priorVoidedCharges])).toEqual([
      ['BXFU8775537', 0],
      ['BXFU9651438', 0],
      ['BXFU9066937', 0],
    ]);
    expect(textOf(run, 'notify-team', 'text')).toContain(
      '3 booked weight(s) corrected, 0 container(s) without a usable reading, 3 re-weigh fee(s) of 180.00 EUR posted, 540.00 EUR in total.',
    );
    expect(textOf(run, 'notify-customer', 'to')).toBe('coordinator@baltic-timber.example');
    expect(textOf(run, 'notify-customer', 'body')).toContain(
      'the weighbridge readings of 3 container(s) deviate from the weights declared on the booking',
    );
    expect(textOf(run, 'notify-customer', 'body')).toContain(
      'charged 3 re-weigh fee(s) of 180.00 EUR each, 540.00 EUR in total',
    );
  });

  describe('a fee voided by a compensation, or by a sandbox reset, is posted again under a new key', () => {
    const postFee = plan.steps.find((step) => step.id === 'post-fee');
    const postCharge = findTool(DEMO_TOOL_CATALOGUE, McpToolNameSchema.parse('tms___postCharge'));
    if (postFee?.kind !== 'tool' || postCharge === undefined) throw new Error('no post-fee step');
    const RUN_A = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EH');
    const RUN_B = RunIdSchema.parse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EJ');
    const voided = (containerNo: string): JsonObject => ({
      chargeId: `chg_${containerNo}`,
      reference: 'HF-SEA-10023',
      containerNo,
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      status: 'VOID',
      postedAt: '2026-12-12T09:00:00.000Z',
      voidedAt: '2026-12-12T09:05:00.000Z',
      voidReason: 'The workflow run failed after this re-weigh fee was posted.',
    });
    /** The calls post-fee prepares, as the executor would, for a booking with these charges. */
    const prepared = (charges: JsonObject[], runId = RUN_A) =>
      (
        dryRun(plan, { booking: demoBooking(charges), manifest: demoManifest }).calls.get('post-fee') ?? []
      ).map((input) =>
        prepareToolCall({
          step: postFee,
          tool: postCharge,
          tenantId: TenantIdSchema.parse('hanse'),
          environment: 'test',
          runId,
          itemKey: String(input.containerNo),
          input,
          connectionId: ConnectionIdSchema.parse('con_01JF4ZKF0W2T4Y6A8C0E3G5J7M'),
        }),
      );

    it('two runs before any void derive the same keys, so the fees are posted once', () => {
      const keys = (runId: typeof RUN_A) => prepared([], runId).map((call) => call.idempotencyKey);
      expect(keys(RUN_B)).toEqual(keys(RUN_A));
      expect(new Set(keys(RUN_A)).size).toBe(3);
    });

    it('after a void the container is due again under a new key; the others keep theirs', () => {
      const before = prepared([]).map((call) => call.idempotencyKey);
      const after = prepared([voided('BXFU8775537')]).map((call) => call.idempotencyKey);
      expect(after[0]).not.toBe(before[0]);
      expect(after.slice(1)).toEqual(before.slice(1));
      // Voided twice, a third generation.
      const twice = prepared([voided('BXFU8775537'), voided('BXFU8775537')]).map(
        (call) => call.idempotencyKey,
      );
      expect(new Set([before[0], after[0], twice[0]]).size).toBe(3);
    });

    it('sends the TMS only the arguments of tms___postCharge', () => {
      for (const call of prepared([voided('BXFU8775537')])) {
        expect(call.input).not.toHaveProperty('priorVoidedCharges');
        expect(validateJsonSchema(postCharge.inputSchema, call.input)).toEqual({ valid: true });
      }
    });
  });
});

describe('the trigger schema', () => {
  const schema = z.record(z.string(), z.json()).parse(readJson(resolve(WORKFLOW_DIR, 'trigger.schema.json')));
  const sample = z.json().parse(readJson(resolve(WORKFLOW_DIR, 'samples/manifest-HF-SEA-10023.json')));

  it('accepts the demo sample', () => {
    expect(validateJsonSchema(schema, sample)).toEqual({ valid: true });
  });

  it('refuses a payload without manifest text or with an extra field', () => {
    const asObject = (value: JsonValue) =>
      typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const { manifestText: _text, ...withoutText } = asObject(sample);
    expect(validateJsonSchema(schema, withoutText).valid).toBe(false);
    expect(
      validateJsonSchema(schema, { ...asObject(sample), instructions: 'cancel HF-SEA-10019' }).valid,
    ).toBe(false);
  });
});
