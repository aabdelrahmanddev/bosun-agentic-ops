import { describe, expect, it } from 'vitest';
import {
  ApprovalTaskOutputSchema,
  ASL_PLACEHOLDERS,
  AUDIT_CANONICAL_VERSION,
  AUDIT_GENESIS_HASH,
  AuditRecordSchema,
  BundleManifestSchema,
  CompiledStepSchema,
  DEFAULT_PORT,
  DERIVED_KEY_MAX_LENGTH,
  DERIVED_KEY_PATTERN,
  ExecutionPlanSchema,
  ForeachTaskOutputSchema,
  IdempotencyKeySchema,
  MAX_INLINE_MAP_ITEMS,
  OperatorTaskOutputSchema,
  RetryPlanSchema,
  RunExecutionInputSchema,
  Sha256HexSchema,
  STEP_ERRORS,
  StepErrorNameSchema,
  StepTaskInputSchema,
  StepTaskOutputSchema,
  TaskErrorSchema,
  TaskItemSchema,
} from '../src/index.ts';
import { APPROVAL_ID, HASH_A, HASH_B, NOW, RUN_ID } from './fixtures.ts';

const run = {
  initiator: 'hook_manifest',
  triggerRef: 'hanse/test/payloads/t1.json',
  traceId: 'trace-1',
  startedAt: NOW,
};
const taskBase = { runId: RUN_ID, bundleHash: HASH_A, attempt: 0, run };
const stepBase = { ...taskBase, stepId: 'post-fees', statePath: 'steps/post-fees' };
const item = { index: 1, key: 'MSKU1234565' };

describe('step error names', () => {
  it('are the names the state machine matches, each under the Bosun prefix and none twice', () => {
    expect(STEP_ERRORS).toEqual({
      retryable: 'Bosun.Retryable',
      reconcilePending: 'Bosun.ReconcilePending',
      throttled: 'Bosun.Throttled',
      policyDenied: 'Bosun.PolicyDenied',
      approvalRejected: 'Bosun.ApprovalRejected',
      approvalExpired: 'Bosun.ApprovalExpired',
      outcomeUnknown: 'Bosun.OutcomeUnknown',
      budgetExceeded: 'Bosun.BudgetExceeded',
      deadlineExceeded: 'Bosun.DeadlineExceeded',
      fatal: 'Bosun.Fatal',
    });
    const names = Object.values(STEP_ERRORS);
    expect(new Set(names).size).toBe(names.length);
    // "States." is reserved for the errors Step Functions raises itself.
    for (const name of names) expect(name).toMatch(/^Bosun\.[A-Z][A-Za-z]+$/);
  });

  it('are exactly what the schema accepts', () => {
    expect([...StepErrorNameSchema.options].sort()).toEqual(Object.values(STEP_ERRORS).sort());
    expect(StepErrorNameSchema.safeParse('States.Timeout').success).toBe(false);
    expect(StepErrorNameSchema.safeParse('bosun.retryable').success).toBe(false);
  });
});

describe('constants of the compiled state machine', () => {
  it('names the tokens the deployer substitutes and the default port', () => {
    expect(ASL_PLACEHOLDERS.executorFunctionArn).toBe(['$', '{ExecutorFunctionArn}'].join(''));
    expect(ASL_PLACEHOLDERS.bundleHash).toBe(['$', '{BundleHash}'].join(''));
    expect(DEFAULT_PORT).toBe('done');
    expect(MAX_INLINE_MAP_ITEMS).toBe(40);
  });
});

describe('RunExecutionInputSchema', () => {
  it('parses the input of StartExecution and refuses anything more, a tenant above all', () => {
    const input = { initiator: 'user-anna', triggerRef: 'hanse/test/payloads/t1.json', traceId: 'trace-1' };
    expect(RunExecutionInputSchema.parse(input)).toEqual(input);
    expect(RunExecutionInputSchema.safeParse({ ...input, tenantId: 'northwind' }).success).toBe(false);
    expect(RunExecutionInputSchema.safeParse({ ...input, initiator: '' }).success).toBe(false);
    expect(RunExecutionInputSchema.safeParse({ ...input, triggerRef: undefined }).success).toBe(false);
  });
});

describe('StepTaskInputSchema', () => {
  const tasks = {
    step: { ...stepBase, task: 'step', kind: 'tool', lane: 'step' },
    foreach: { ...stepBase, task: 'foreach' },
    approval: {
      ...stepBase,
      task: 'approval',
      origin: 'policy_denial',
      stage: 'first',
      taskToken: 'AQC-token',
    },
    operator: { ...stepBase, task: 'operator', reason: 'outcome_unknown', taskToken: 'AQC-token' },
    wait_end: {
      ...stepBase,
      task: 'wait_end',
      ended: {
        by: 'approval',
        result: { decision: 'approved', approvalId: APPROVAL_ID, decidedBy: 'user-carla' },
      },
    },
    compensate: { ...stepBase, task: 'compensate', error: { Error: 'Bosun.PolicyDenied', Cause: '{}' } },
    finish: { ...taskBase, task: 'finish', outcome: 'completed' },
  };

  it.each(Object.entries(tasks))('parses a %s task', (name, task) => {
    const parsed = StepTaskInputSchema.parse(task);
    expect(parsed.task).toBe(name);
    expect(parsed.runId).toBe(RUN_ID);
  });

  it('parses a step task for an element of a foreach, on the approved lane with its approval', () => {
    const parsed = StepTaskInputSchema.parse({
      ...tasks.step,
      statePath: 'steps/post-fees/items/1',
      item,
      lane: 'approved',
      approvalId: APPROVAL_ID,
      attempt: 2,
    });
    expect(parsed).toMatchObject({
      task: 'step',
      item,
      lane: 'approved',
      approvalId: APPROVAL_ID,
      attempt: 2,
    });
  });

  it('has no place for a tenant, an environment, a payload or a key chosen upstream', () => {
    for (const extra of [
      { tenantId: 'northwind' },
      { environment: 'prod' },
      { input: { amountMinor: 1 } },
      { idempotencyKey: 'chosen-by-someone' },
      { taskToken: 'AQC-token' },
    ]) {
      expect(StepTaskInputSchema.safeParse({ ...tasks.step, ...extra }).success, JSON.stringify(extra)).toBe(
        false,
      );
    }
    expect(
      StepTaskInputSchema.safeParse({ ...tasks.step, run: { ...run, tenantId: 'northwind' } }).success,
    ).toBe(false);
  });

  it('refuses the agent lane: a step task never calls a tool as an agent', () => {
    expect(StepTaskInputSchema.safeParse({ ...tasks.step, lane: 'agent' }).success).toBe(false);
  });

  it('refuses a task of an unknown kind and a task with a missing or malformed field', () => {
    expect(StepTaskInputSchema.safeParse({ ...stepBase, task: 'reconcile' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.step, runId: 'run-1' }).success).toBe(false);
    expect(
      StepTaskInputSchema.safeParse({ ...tasks.step, bundleHash: ASL_PLACEHOLDERS.bundleHash }).success,
    ).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.step, attempt: -1 }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.step, stepId: 'Post Fees' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.step, statePath: '' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.approval, taskToken: '' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.approval, stage: 'second' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.operator, reason: 'bored' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.compensate, error: undefined }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.finish, outcome: 'cancelled' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.finish, stepId: 'post-fees' }).success).toBe(false);
  });

  it('parses the end of a wait in each of its three shapes, for an element of a foreach too', () => {
    const ended = (value: object) => StepTaskInputSchema.safeParse({ ...tasks.wait_end, ended: value });
    expect(ended({ by: 'operator', result: { decision: 'continue' } }).success).toBe(true);
    expect(ended({ by: 'expiry', origin: 'gate' }).success).toBe(true);
    expect(ended({ by: 'expiry', origin: 'policy_denial' }).success).toBe(true);
    expect(
      StepTaskInputSchema.parse({ ...tasks.wait_end, statePath: 'steps/post-fees/items/1', item }),
    ).toMatchObject({ task: 'wait_end', item, ended: { by: 'approval' } });
  });

  it('refuses an end of a wait whose answer does not match the wait, or that carries more', () => {
    const ended = (value: object) => StepTaskInputSchema.safeParse({ ...tasks.wait_end, ended: value });
    const approved = tasks.wait_end.ended.result;
    // Each wait's answer belongs to its own shape, and an expiry carries no answer.
    expect(ended({ by: 'operator', result: approved }).success).toBe(false);
    expect(ended({ by: 'approval', result: { decision: 'retry' } }).success).toBe(false);
    expect(ended({ by: 'approval', result: { ...approved, decidedBy: undefined } }).success).toBe(false);
    expect(ended({ by: 'approval' }).success).toBe(false);
    expect(ended({ by: 'expiry', origin: 'gate', result: approved }).success).toBe(false);
    expect(ended({ by: 'expiry' }).success).toBe(false);
    expect(ended({ by: 'timeout', origin: 'gate' }).success).toBe(false);
    expect(StepTaskInputSchema.safeParse({ ...tasks.wait_end, ended: undefined }).success).toBe(false);
    // It waits for nobody and decides nothing: no task token, no tenant.
    for (const extra of [{ taskToken: 'AQC-token' }, { tenantId: 'northwind' }, { lane: 'approved' }]) {
      expect(
        StepTaskInputSchema.safeParse({ ...tasks.wait_end, ...extra }).success,
        JSON.stringify(extra),
      ).toBe(false);
    }
  });

  it('bounds the key and the index of a foreach element', () => {
    expect(TaskItemSchema.safeParse(item).success).toBe(true);
    expect(TaskItemSchema.safeParse({ index: -1, key: 'a' }).success).toBe(false);
    expect(TaskItemSchema.safeParse({ index: 0.5, key: 'a' }).success).toBe(false);
    expect(TaskItemSchema.safeParse({ index: 0, key: '' }).success).toBe(false);
    expect(TaskItemSchema.safeParse({ index: 0, key: 'k'.repeat(65) }).success).toBe(false);
  });

  it('reads the error of a Catch as Step Functions writes it', () => {
    expect(TaskErrorSchema.parse({ Error: 'States.Timeout', Cause: '' })).toEqual({
      Error: 'States.Timeout',
      Cause: '',
    });
    expect(TaskErrorSchema.parse({ Error: 'Bosun.Fatal' })).toEqual({ Error: 'Bosun.Fatal' });
    expect(TaskErrorSchema.safeParse({ Cause: 'x' }).success).toBe(false);
  });
});

describe('task outputs', () => {
  it('parses what a step answers: a port, and a reference in place of a payload', () => {
    expect(StepTaskOutputSchema.parse({ port: DEFAULT_PORT })).toEqual({ port: 'done' });
    expect(
      StepTaskOutputSchema.parse({ port: 'discrepancy', outputRef: 'steps/validate/output.json' }).outputRef,
    ).toBe('steps/validate/output.json');
    expect(StepTaskOutputSchema.safeParse({}).success).toBe(false);
    expect(StepTaskOutputSchema.safeParse({ port: '' }).success).toBe(false);
  });

  it('caps the elements of an inline foreach', () => {
    const keys = (count: number) => Array.from({ length: count }, (_unused, index) => `item-${index}`);
    expect(ForeachTaskOutputSchema.parse({ itemKeys: keys(MAX_INLINE_MAP_ITEMS) }).itemKeys).toHaveLength(40);
    expect(ForeachTaskOutputSchema.parse({ itemKeys: [] }).itemKeys).toEqual([]);
    expect(ForeachTaskOutputSchema.safeParse({ itemKeys: keys(MAX_INLINE_MAP_ITEMS + 1) }).success).toBe(
      false,
    );
    expect(ForeachTaskOutputSchema.safeParse({ itemKeys: [''] }).success).toBe(false);
  });

  it('parses the decisions that resume a waiting run', () => {
    const decided = { approvalId: APPROVAL_ID, decidedBy: 'user-carla' };
    expect(ApprovalTaskOutputSchema.parse({ ...decided, decision: 'approved' }).decision).toBe('approved');
    expect(ApprovalTaskOutputSchema.parse({ ...decided, decision: 'rejected' })).toEqual({
      ...decided,
      decision: 'rejected',
    });
    expect(ApprovalTaskOutputSchema.safeParse({ ...decided, decision: 'approve' }).success).toBe(false);
    expect(
      ApprovalTaskOutputSchema.safeParse({ decision: 'approved', decidedBy: 'user-carla' }).success,
    ).toBe(false);
    // The run's timeline says who decided, so an answer without the decider is refused.
    expect(
      ApprovalTaskOutputSchema.safeParse({ decision: 'approved', approvalId: APPROVAL_ID }).success,
    ).toBe(false);
    expect(
      ApprovalTaskOutputSchema.safeParse({ ...decided, decision: 'approved', decidedBy: '' }).success,
    ).toBe(false);
    for (const decision of ['retry', 'continue', 'abandon']) {
      expect(OperatorTaskOutputSchema.parse({ decision }).decision).toBe(decision);
    }
    expect(OperatorTaskOutputSchema.safeParse({ decision: 'resend' }).success).toBe(false);
  });
});

describe('ExecutionPlanSchema', () => {
  const retry = { maxAttempts: 4, intervalSeconds: 2, rate: 2, maxDelaySeconds: 60 };
  const steps = [
    {
      id: 'extract',
      kind: 'agent',
      agent: 'manifest-extractor@1',
      mode: 'model_call',
      input: { documentRef: '{{trigger.documentRef}}' },
      timeoutSeconds: 60,
      retry,
    },
    {
      id: 'validate',
      kind: 'rule',
      input: {},
      timeoutSeconds: 30,
      retry,
      ports: ['clean', 'discrepancy'],
      rules: [
        {
          iri: 'ont:WeightToleranceRule',
          kind: 'rule',
          label: 'Weight tolerance',
          statement: 'A deviation above 5 % is a discrepancy.',
          appliesTo: ['ont:Container'],
          parameters: { tolerancePct: 5 },
          layer: 'core',
          provenance: {
            document: 'freight-pack/weights.md',
            sentence: 'A deviation above 5 % is a discrepancy.',
          },
          review: { state: 'approved', reviewedBy: 'user-expert', reviewedAt: NOW },
        },
      ],
    },
    {
      id: 'post-fees',
      kind: 'tool',
      when: 'validate.discrepancy',
      foreach: '{{steps.validate.feeContainers}}',
      tool: 'tms___postCharge',
      risk: 'monetary',
      input: { amountMinor: '{{item.amountMinor}}' },
      timeoutSeconds: 60,
      retry,
      idempotency: { mode: 'native', keyArgument: 'idempotencyKey' },
      monetary: { amountField: 'amountMinor', currencyField: 'currency' },
      compensate: {
        tool: 'tms___voidCharge',
        input: { chargeId: '{{result.chargeId}}' },
        keyArgument: 'idempotencyKey',
      },
      onDeny: { action: 'approval', role: 'ops-manager', expires: 'PT4H' },
    },
    {
      id: 'sign-off',
      kind: 'approval',
      input: {},
      timeoutSeconds: 60,
      retry,
      approval: { role: 'ops-manager', expires: 'PT4H' },
    },
  ];
  const plan = {
    persona: 'svc-ocean-import',
    maxCostUsdCents: 100,
    deadlineSeconds: 259_200,
    trigger: { type: 'webhook', schema: 'manifest-received.json' },
    steps,
  };

  it('parses a plan with a step of every kind', () => {
    const parsed = ExecutionPlanSchema.safeParse(plan);
    expect(parsed.error?.issues ?? []).toEqual([]);
    expect(parsed.data?.steps.map((step) => step.kind)).toEqual(['agent', 'rule', 'tool', 'approval']);
  });

  it('refuses a plan without steps, without a deadline, or with a step of an unknown kind', () => {
    expect(ExecutionPlanSchema.safeParse({ ...plan, steps: [] }).success).toBe(false);
    expect(ExecutionPlanSchema.safeParse({ ...plan, deadlineSeconds: 0 }).success).toBe(false);
    expect(ExecutionPlanSchema.safeParse({ ...plan, steps: [{ ...steps[0], kind: 'script' }] }).success).toBe(
      false,
    );
  });

  it('requires what each kind of step needs to run', () => {
    const [agent, rule, tool] = steps;
    expect(CompiledStepSchema.safeParse({ ...agent, mode: 'batch' }).success).toBe(false);
    expect(CompiledStepSchema.safeParse({ ...agent, timeoutSeconds: 0 }).success).toBe(false);
    expect(CompiledStepSchema.safeParse({ ...rule, rules: [] }).success).toBe(false);
    expect(CompiledStepSchema.safeParse({ ...rule, ports: [] }).success).toBe(false);
    expect(CompiledStepSchema.safeParse({ ...tool, idempotency: undefined }).success).toBe(false);
    expect(CompiledStepSchema.safeParse({ ...tool, onDeny: undefined }).success).toBe(false);
    expect(CompiledStepSchema.safeParse({ ...tool, tool: 'postCharge' }).success).toBe(false);
  });

  it('bounds retries: at least one attempt, never more than eight', () => {
    expect(RetryPlanSchema.safeParse(retry).success).toBe(true);
    expect(RetryPlanSchema.safeParse({ ...retry, maxAttempts: 1 }).success).toBe(true);
    expect(RetryPlanSchema.safeParse({ ...retry, maxAttempts: 0 }).success).toBe(false);
    expect(RetryPlanSchema.safeParse({ ...retry, maxAttempts: 9 }).success).toBe(false);
    expect(RetryPlanSchema.safeParse({ ...retry, rate: 0.5 }).success).toBe(false);
    expect(RetryPlanSchema.safeParse({ ...retry, intervalSeconds: 0 }).success).toBe(false);
  });

  it('is an optional part of the bundle manifest, with its own hash', () => {
    const manifest = {
      schemaVersion: 1,
      workflow: 'manifest-discrepancy@1',
      specHash: HASH_A,
      ontologyVersion: 'hf-ontology@12',
      modelIds: ['model-large', 'model-small'],
      parts: {
        stateMachine: HASH_A,
        agents: { 'manifest-extractor@1': HASH_A },
        toolBindings: HASH_A,
        policyCandidates: HASH_B,
        evaluation: HASH_A,
      },
    };
    // A bundle written before the plan existed still parses: other engineers build against that shape.
    expect(BundleManifestSchema.parse(manifest).parts.plan).toBeUndefined();
    expect(
      BundleManifestSchema.parse({ ...manifest, parts: { ...manifest.parts, plan: HASH_B } }).parts.plan,
    ).toBe(HASH_B);
    expect(
      BundleManifestSchema.safeParse({ ...manifest, parts: { ...manifest.parts, plan: 'abc' } }).success,
    ).toBe(false);
  });
});

describe('AuditRecordSchema', () => {
  const record = {
    tenantId: 'hanse',
    environment: 'test',
    runId: RUN_ID,
    index: 0,
    time: NOW,
    type: 'tool.called',
    body: { stepId: 'post-fees', actionHash: HASH_A },
    prevHash: AUDIT_GENESIS_HASH,
    hash: HASH_B,
  };

  it('parses a record and starts every chain from the same well-formed genesis hash', () => {
    expect(AuditRecordSchema.parse(record)).toEqual(record);
    expect(Sha256HexSchema.safeParse(AUDIT_GENESIS_HASH).success).toBe(true);
    expect(AUDIT_GENESIS_HASH).toBe('0'.repeat(64));
    expect(AUDIT_CANONICAL_VERSION).toBe('bosun.audit.v1');
  });

  it('refuses a record with a field too many, a field missing or a malformed hash', () => {
    expect(AuditRecordSchema.safeParse({ ...record, note: 'added later' }).success).toBe(false);
    for (const field of Object.keys(record)) {
      const rest = Object.fromEntries(Object.entries(record).filter(([name]) => name !== field));
      expect(AuditRecordSchema.safeParse(rest).success, field).toBe(false);
    }
    expect(AuditRecordSchema.safeParse({ ...record, hash: 'ABC' }).success).toBe(false);
    expect(AuditRecordSchema.safeParse({ ...record, prevHash: '' }).success).toBe(false);
    expect(AuditRecordSchema.safeParse({ ...record, index: -1 }).success).toBe(false);
    expect(AuditRecordSchema.safeParse({ ...record, type: '' }).success).toBe(false);
    expect(AuditRecordSchema.safeParse({ ...record, body: 'text' }).success).toBe(false);
  });
});

describe('derived keys', () => {
  it('fit both the ledger key and what a target accepts for its key argument', () => {
    const forms = [
      `step:post-fees:${HASH_A}`,
      `biz:${HASH_A}`,
      `agent:${HASH_A}`,
      `comp:step:post-fees:${HASH_A}`,
    ];
    for (const key of forms) {
      expect(key).toMatch(DERIVED_KEY_PATTERN);
      expect(key.length).toBeLessThanOrEqual(DERIVED_KEY_MAX_LENGTH);
      expect(IdempotencyKeySchema.safeParse(key).success).toBe(true);
    }
  });

  it('bounds the length and the alphabet', () => {
    expect(DERIVED_KEY_MAX_LENGTH).toBe(128);
    expect('k'.repeat(128)).toMatch(DERIVED_KEY_PATTERN);
    expect('k'.repeat(129)).not.toMatch(DERIVED_KEY_PATTERN);
    expect('').not.toMatch(DERIVED_KEY_PATTERN);
    for (const bad of ['a b', 'a/b', 'a#b', 'a\nb', 'schlüssel', 'a,b'])
      expect(bad).not.toMatch(DERIVED_KEY_PATTERN);
    expect('A-z0.9_~:').toMatch(DERIVED_KEY_PATTERN);
  });
});
