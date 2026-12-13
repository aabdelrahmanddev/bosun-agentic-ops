/**
 * Test data shared by the contract tests. Plain objects, as an author or a service would write them, so that
 * every test goes through a schema.
 */

/** A deep copy that a test may change without touching the fixture. */
export function clone<T>(value: T): T {
  return structuredClone(value);
}

export const RUN_ID = 'run_01JF4ZK8Q2N7M3X5V9B6C0D1EH';
export const APPROVAL_ID = 'apr_01JF4ZKB7T0R2W4Y6A8C1E3G5J';
export const POLICY_ID = 'pol_01JF4ZKD9V1S3X5Z7B9D2F4H6K';
export const CONNECTION_ID = 'con_01JF4ZKF0W2T4Y6A8C0E3G5J7M';
export const HASH_A = 'a'.repeat(64);
export const HASH_B = 'b'.repeat(64);
export const NOW = '2026-12-13T10:15:00.000Z';

/** The manifest-discrepancy workflow of the design (§6.2, §13), as a Workflow Spec document. */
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
        required: ['cause', 'evidence'],
        properties: { cause: { type: 'string' }, evidence: { type: 'array', items: { type: 'string' } } },
      },
      limits: { maxTurns: 12, maxTokens: 60000, maxToolCalls: 10 },
      liveContext: 'optional',
    },
  ],
  steps: [
    { id: 'extract', kind: 'agent', agent: 'manifest-extractor@1', timeout: 'PT60S' },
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
      rules: ['ont:WeightToleranceRule', 'ont:Iso6346CheckDigit'],
      ports: ['clean', 'discrepancy'],
    },
    { id: 'investigate', kind: 'agent', when: 'validate.discrepancy', agent: 'discrepancy-investigator@1' },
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
        correctedKg: '{{item.grossKg}}',
      },
      idempotency: { mode: 'lookup', key: ['reference', 'containerNo', 'correctedKg'] },
      compensate: {
        tool: 'tms___correctWeight',
        input: {
          reference: '{{steps.extract.shipmentRef}}',
          containerNo: '{{item.containerNo}}',
          declaredKg: '{{item.grossKg}}',
          correctedKg: '{{item.declaredKg}}',
        },
      },
      onDeny: { action: 'approval', role: 'ops-approver', expires: 'PT4H' },
    },
    {
      id: 'post-fees',
      kind: 'tool',
      when: 'validate.discrepancy',
      foreach: '{{steps.validate.overweightContainers}}',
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

export const stageConfig = {
  stage: 'dev',
  region: 'us-east-1',
  accounts: { cell: '111122223333', pool: '111122223333', sandbox: '111122223333' },
  models: {
    extract: { modelId: 'model-small', fallbackModelId: 'model-large' },
    agent: { modelId: 'model-large', fallbackModelId: 'model-small' },
  },
  budget: { monthlyUsd: 100, actualAlertPct: [60, 85], forecastAlertPct: [100] },
  ownerEmail: 'owner@example.com',
  tags: { costCentre: 'platform' },
};

export const runContextClaims = {
  typ: 'bosun.run-context',
  iss: 'bosun-dev',
  tid: 'hanse',
  env: 'test',
  run: RUN_ID,
  step: 'post-fees',
  wfv: 'manifest-discrepancy@1',
  bundle: HASH_A,
  ini: 'hook_manifest',
  obo: 'svc-ocean-import',
  tools: ['tms___postCharge'],
  conn: { tms: CONNECTION_ID },
  limits: { tms___postCharge: { sumMinor: 50000, count: 5 } },
  budget: 100,
  deadline: 1_797_000_000,
  gen: 0,
  iat: 1_796_740_000,
  exp: 1_796_740_600,
};

export const postChargeAction = {
  tenantId: 'hanse',
  environment: 'test',
  tool: 'tms___postCharge',
  input: {
    reference: 'HF-SEA-10023',
    containerNo: 'MSKU1234565',
    chargeType: 'REWEIGH_FEE',
    amountMinor: 18000,
    currency: 'EUR',
    idempotencyKey: 'biz:3f2a',
  },
  idempotencyKey: 'biz:3f2a',
  connectionId: CONNECTION_ID,
};

const eventBase = { tenantId: 'hanse', environment: 'test', runId: RUN_ID, time: NOW, traceId: 'trace-1' };

/** One valid event of every type, in the order a run would emit them. */
export const runEvents = [
  {
    ...eventBase,
    seq: 0,
    type: 'run.started',
    workflow: 'manifest-discrepancy@1',
    bundleHash: HASH_A,
    initiator: 'hook_manifest',
    persona: 'svc-ocean-import',
    triggerRef: `hanse/test/payloads/${RUN_ID}/trigger.json`,
  },
  { ...eventBase, seq: 1, type: 'step.started', stepId: 'extract', kind: 'agent', attempt: 1 },
  {
    ...eventBase,
    seq: 2,
    type: 'model.called',
    stepId: 'extract',
    modelId: 'model-small',
    modelRole: 'extract',
    fallback: false,
    inputTokens: 2100,
    outputTokens: 340,
    latencyMs: 1800,
    costMicroUsd: 3800,
  },
  { ...eventBase, seq: 3, type: 'step.completed', stepId: 'extract', attempt: 1, outputHash: HASH_B },
  {
    ...eventBase,
    seq: 4,
    type: 'context.queried',
    stepId: 'investigate',
    latencyMs: 420,
    ref: {
      query: 'What applies when a declared container weight differs from the booking?',
      resultHash: HASH_B,
      ontologyVersion: 'hf-ontology@12',
      asOf: NOW,
      persona: 'svc-ocean-import',
    },
  },
  {
    ...eventBase,
    seq: 5,
    type: 'tool.called',
    stepId: 'post-fees',
    itemKey: 'MSKU1234565',
    tool: 'tms___postCharge',
    lane: 'step',
    decision: 'allowed',
    outcome: 'succeeded',
    idempotencyKey: 'biz:3f2a',
    ledgerState: 'COMMITTED',
    latencyMs: 310,
  },
  {
    ...eventBase,
    seq: 6,
    type: 'tool.called',
    stepId: 'post-fees',
    itemKey: 'TGHU7654321',
    tool: 'tms___postCharge',
    lane: 'step',
    decision: 'denied',
    outcome: 'not_called',
    idempotencyKey: 'biz:9c1d',
    latencyMs: 45,
  },
  {
    ...eventBase,
    seq: 7,
    type: 'approval.requested',
    stepId: 'post-fees',
    itemKey: 'TGHU7654321',
    approvalId: APPROVAL_ID,
    actionHash: HASH_A,
    requiredRole: 'ops-approver',
    expiresAt: NOW,
  },
  { ...eventBase, seq: 8, type: 'run.parked', reason: 'approval', stepId: 'post-fees' },
  {
    ...eventBase,
    seq: 9,
    type: 'approval.expired',
    stepId: 'post-fees',
    approvalId: APPROVAL_ID,
    escalatedTo: 'finance-approver',
  },
  {
    ...eventBase,
    seq: 10,
    type: 'approval.decided',
    stepId: 'post-fees',
    approvalId: APPROVAL_ID,
    verdict: 'approve',
    decidedBy: 'user-carla',
  },
  { ...eventBase, seq: 11, type: 'run.resumed', stepId: 'post-fees' },
  {
    ...eventBase,
    seq: 12,
    type: 'step.failed',
    stepId: 'correct-weight',
    attempt: 1,
    error: { code: 'upstream_timeout', message: 'The TMS did not answer in time.' },
  },
  {
    ...eventBase,
    seq: 13,
    type: 'step.retried',
    stepId: 'correct-weight',
    attempt: 2,
    cause: { code: 'upstream_timeout', message: 'The TMS did not answer in time.' },
  },
  {
    ...eventBase,
    seq: 14,
    type: 'compensation.started',
    stepId: 'post-fees',
    tool: 'tms___voidCharge',
    idempotencyKey: 'comp:biz:3f2a',
  },
  {
    ...eventBase,
    seq: 15,
    type: 'compensation.completed',
    stepId: 'post-fees',
    tool: 'tms___voidCharge',
    outcome: 'succeeded',
  },
  { ...eventBase, seq: 16, type: 'run.completed', costMicroUsd: 41200, auditHash: HASH_B },
  {
    ...eventBase,
    seq: 17,
    type: 'run.failed',
    error: { code: 'budget_exceeded', message: 'The run reached its budget.' },
    costMicroUsd: 1_000_000,
  },
  { ...eventBase, seq: 18, type: 'run.cancelled', cancelledBy: 'user-anna', reason: 'Duplicate manifest' },
];
