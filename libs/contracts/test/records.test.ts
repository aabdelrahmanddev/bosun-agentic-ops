import { describe, expect, it } from 'vitest';
import {
  APPROVAL_STATES,
  ApprovalRequestMessageSchema,
  ApprovalRequestSchema,
  ApprovalTokenClaimsSchema,
  BundleManifestSchema,
  ConnectionSchema,
  ContextAnswerSchema,
  CustomPolicyPipelineSchema,
  canTransitionApproval,
  DurableCounterSchema,
  decodeSignedEnvelope,
  ERROR_CODES,
  ERROR_HTTP_STATUS,
  ErrorBodySchema,
  encodeSignedEnvelope,
  GATEWAY_HEADERS,
  isPlatformError,
  LedgerEntrySchema,
  MoneySchema,
  OntologyElementSchema,
  PlatformError,
  PolicyDecisionRecordSchema,
  PolicyRecordSchema,
  policySessionId,
  RUN_EVENT_DETAIL_TYPE,
  RUN_EVENT_SOURCE,
  RunContextClaimsSchema,
  RunEventEnvelopeSchema,
  RunEventSchema,
  RunIdSchema,
} from '../src/index.ts';
import {
  APPROVAL_ID,
  CONNECTION_ID,
  clone,
  HASH_A,
  HASH_B,
  NOW,
  POLICY_ID,
  postChargeAction,
  RUN_ID,
  runContextClaims,
  runEvents,
} from './fixtures.ts';

describe('PlatformError', () => {
  it('maps every code to an HTTP status', () => {
    for (const code of ERROR_CODES) {
      expect(ERROR_HTTP_STATUS[code]).toBeGreaterThanOrEqual(400);
    }
    expect(new PlatformError('not_found', 'No such run.').status).toBe(404);
    expect(new PlatformError('compile_error', 'The spec did not compile.').status).toBe(422);
  });

  it('serialises to the error body without its cause, and back', () => {
    const error = new PlatformError('policy_denied', 'The call was denied.', {
      details: { tool: 'tms___postCharge' },
      cause: new Error('engine log line'),
    });
    const body = error.toBody('trace-1');

    expect(ErrorBodySchema.parse(body)).toEqual({
      error: {
        code: 'policy_denied',
        message: 'The call was denied.',
        details: { tool: 'tms___postCharge' },
        traceId: 'trace-1',
      },
    });
    expect(JSON.stringify(body)).not.toContain('engine log line');

    const rebuilt = PlatformError.fromBody(body);
    expect(isPlatformError(rebuilt, 'policy_denied')).toBe(true);
    expect(rebuilt.details).toEqual({ tool: 'tms___postCharge' });
  });

  it('is told apart from other errors and other codes', () => {
    expect(isPlatformError(new Error('x'))).toBe(false);
    expect(isPlatformError(new PlatformError('internal', 'x'), 'validation')).toBe(false);
    expect(ErrorBodySchema.safeParse({ error: { code: 'teapot', message: 'x' } }).success).toBe(false);
  });
});

describe('MoneySchema', () => {
  it('accepts integer minor units with a currency', () => {
    expect(MoneySchema.parse({ amountMinor: 18000, currency: 'EUR' })).toEqual({
      amountMinor: 18000,
      currency: 'EUR',
    });
  });

  it.each([
    [{ amountMinor: 180.5, currency: 'EUR' }],
    [{ amountMinor: '18000', currency: 'EUR' }],
    [{ amountMinor: 18000, currency: 'eur' }],
    [{ amountMinor: 18000 }],
    [{ amount: 180, amountMinor: 18000, currency: 'EUR' }],
  ])('rejects %j', (value) => {
    expect(MoneySchema.safeParse(value).success).toBe(false);
  });
});

describe('run context', () => {
  it('round-trips the claims', () => {
    const claims = RunContextClaimsSchema.parse(runContextClaims);

    expect(RunContextClaimsSchema.parse(JSON.parse(JSON.stringify(claims)))).toEqual(claims);
    expect(claims.limits).toEqual({ tms___postCharge: { sumMinor: 50000, count: 5 } });
  });

  it.each([
    ['an unknown claim', { admin: true }, ''],
    ['an approval token presented as a run context', { typ: 'bosun.approval' }, 'typ'],
    ['an unknown environment', { env: 'staging' }, 'env'],
    ['a tenant id that is not a slug', { tid: 'hanse#prod' }, 'tid'],
    ['a tool that is not an MCP name', { tools: ['postCharge'] }, 'tools.0'],
    [
      'a limit with a fraction',
      { limits: { tms___postCharge: { sumMinor: 500.5 } } },
      'limits.tms___postCharge.sumMinor',
    ],
    ['a negative generation', { gen: -1 }, 'gen'],
    ['a missing expiry', { exp: undefined }, 'exp'],
  ])('rejects %s', (_name, change, path) => {
    const result = RunContextClaimsSchema.safeParse({ ...runContextClaims, ...change });

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });

  it('names the policy session after the run, with a suffix after a policy change', () => {
    const run = RunIdSchema.parse(RUN_ID);

    expect(policySessionId(run, 0)).toBe(RUN_ID);
    expect(policySessionId(run, 2)).toBe(`${RUN_ID}-g2`);
  });

  it('fixes the header names of a gateway call', () => {
    expect(GATEWAY_HEADERS).toEqual({
      runContext: 'x-bosun-run-context',
      stepId: 'x-bosun-step-id',
      idempotencyKey: 'x-bosun-idempotency-key',
      approvalToken: 'x-bosun-approval-token',
      policySessionId: 'x-amzn-bedrock-agentcore-policy-session-id',
    });
  });
});

describe('signed envelope', () => {
  const envelope = {
    payload: 'eyJ0eXAiOiJib3N1bi5ydW4tY29udGV4dCJ9',
    kid: 'arn:aws:kms:us-east-1:111122223333:key/1234abcd-12ab-34cd-56ef-1234567890ab',
    sig: 'MEUCIQDx_-9',
  };

  it('round-trips through the compact form', () => {
    const compact = encodeSignedEnvelope(envelope);

    expect(compact.split('.')).toHaveLength(3);
    expect(decodeSignedEnvelope(compact)).toEqual(envelope);
  });

  it.each(['', 'a.b', 'a.b.c.d', 'a..c', 'pay load.kid.sig', 'payload.kid.sig=='])(
    'refuses "%s" as unauthenticated',
    (compact) => {
      let thrown: unknown;
      try {
        decodeSignedEnvelope(compact);
      } catch (error) {
        thrown = error;
      }

      expect(isPlatformError(thrown, 'unauthenticated')).toBe(true);
    },
  );
});

describe('approvals', () => {
  const request = {
    approvalId: APPROVAL_ID,
    tenantId: 'hanse',
    environment: 'test',
    runId: RUN_ID,
    stepId: 'post-fees',
    itemKey: 'TGHU7654321',
    origin: 'policy_denial',
    action: postChargeAction,
    actionRef: `hanse/test/payloads/${RUN_ID}/post-fees/action.json`,
    actionHash: HASH_A,
    summary: 'Post re-weigh fee €180.00 for TGHU7654321 on HF-SEA-10023',
    reason: 'Fees in this run would total €540.00; the limit without approval is €500.00.',
    amount: { amountMinor: 18000, currency: 'EUR' },
    evidenceRefs: [`hanse/test/payloads/${RUN_ID}/investigate/proposal.json`],
    requiredRole: 'ops-approver',
    limitAttr: 'approvalLimitMinor',
    escalateTo: 'finance-approver',
    state: 'pending',
    requestedBy: 'hook_manifest',
    authoredBy: 'user-ben',
    createdAt: NOW,
    expiresAt: '2026-12-13T14:15:00.000Z',
  };

  it('parses a request and round-trips it', () => {
    const parsed = ApprovalRequestSchema.parse(request);

    expect(ApprovalRequestSchema.parse(JSON.parse(JSON.stringify(parsed)))).toEqual(parsed);
  });

  it('carries no action in the message the executor sends to the cell', () => {
    const { state: _state, createdAt: _createdAt, ...rest } = request;
    const message = ApprovalRequestMessageSchema.parse({ ...rest, taskToken: 'AQCEAAAAKgAAAAMAAAAA' });

    expect('action' in message).toBe(false);
    expect(message.actionHash).toBe(HASH_A);
    expect(ApprovalRequestMessageSchema.safeParse(rest).success).toBe(false);
  });

  it('rejects an amount that is not money in minor units', () => {
    const result = ApprovalRequestSchema.safeParse({
      ...request,
      amount: { amountMinor: 180.0001, currency: 'EUR' },
    });

    expect(result.error?.issues[0]?.path).toEqual(['amount', 'amountMinor']);
  });

  it('allows only the transitions of the state machine', () => {
    const allowed = APPROVAL_STATES.flatMap((from) =>
      APPROVAL_STATES.filter((to) => canTransitionApproval(from, to)).map((to) => `${from}>${to}`),
    );

    expect(allowed.sort()).toEqual(
      [
        'pending>approved',
        'pending>rejected',
        'pending>escalated',
        'pending>expired',
        'escalated>approved',
        'escalated>rejected',
        'escalated>expired',
      ].sort(),
    );
  });

  it('parses the token claims and rejects a token without a nonce or with an extra claim', () => {
    const claims = {
      typ: 'bosun.approval',
      iss: 'bosun-dev',
      tid: 'hanse',
      env: 'test',
      run: RUN_ID,
      step: 'post-fees',
      aid: APPROVAL_ID,
      ah: HASH_A,
      apr: 'user-carla',
      nonce: 'q83vEjRWeJASNFZ4kBI0Vg',
      iat: 1_796_740_000,
      exp: 1_796_740_900,
    };
    const { nonce: _nonce, ...withoutNonce } = claims;

    expect(ApprovalTokenClaimsSchema.parse(claims).ah).toBe(HASH_A);
    expect(ApprovalTokenClaimsSchema.safeParse(withoutNonce).success).toBe(false);
    expect(ApprovalTokenClaimsSchema.safeParse({ ...claims, limit: 1 }).success).toBe(false);
    expect(ApprovalTokenClaimsSchema.safeParse({ ...claims, typ: 'bosun.run-context' }).success).toBe(false);
    expect(RunContextClaimsSchema.safeParse(claims).success).toBe(false);
  });
});

describe('ledger', () => {
  const entry = {
    tenantId: 'hanse',
    environment: 'test',
    idempotencyKey: 'biz:3f2a',
    actionHash: HASH_A,
    state: 'RESERVED',
    attempts: 1,
    runId: RUN_ID,
    stepId: 'post-fees',
    tool: 'tms___postCharge',
    lane: 'step',
    createdAt: NOW,
    updatedAt: NOW,
    expiresAt: 1_830_000_000,
  };

  it('parses an entry in each state', () => {
    for (const state of ['RESERVED', 'COMMITTED', 'FAILED_DEFINITE', 'UNKNOWN']) {
      expect(LedgerEntrySchema.parse({ ...entry, state }).state).toBe(state);
    }
  });

  it.each([
    ['an unknown state', { state: 'PENDING' }, 'state'],
    [
      'a key with a character that could break the sort key',
      { idempotencyKey: 'biz#3f2a' },
      'idempotencyKey',
    ],
    ['zero attempts', { attempts: 0 }, 'attempts'],
    ['a lane that does not exist', { lane: 'admin' }, 'lane'],
  ])('rejects %s', (_name, change, path) => {
    const result = LedgerEntrySchema.safeParse({ ...entry, ...change });

    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });

  it('parses a durable counter and rejects a fractional sum', () => {
    const counter = {
      tenantId: 'hanse',
      environment: 'test',
      runId: RUN_ID,
      tool: 'tms___postCharge',
      count: 2,
      sumMinor: 36000,
      updatedAt: NOW,
      expiresAt: 1_830_000_000,
    };

    expect(DurableCounterSchema.parse(counter).sumMinor).toBe(36000);
    expect(DurableCounterSchema.safeParse({ ...counter, sumMinor: 360.5 }).success).toBe(false);
  });
});

describe('run events', () => {
  it('parses one event of every type and round-trips each', () => {
    const parsed = runEvents.map((event) => RunEventSchema.parse(event));

    expect(new Set(parsed.map((event) => event.type)).size).toBe(RunEventSchema.options.length);
    for (const event of parsed) {
      expect(RunEventSchema.parse(JSON.parse(JSON.stringify(event)))).toEqual(event);
    }
  });

  it('narrows on the type', () => {
    const event = RunEventSchema.parse(runEvents[2]);

    expect(event.type === 'model.called' ? event.costMicroUsd : undefined).toBe(3800);
  });

  it('keeps the element of a foreach on the start and the end of a wait, which name the wait together', () => {
    const base = { ...clone(runEvents[0]), stepId: 'recheck', itemKey: 'MSKU1234565' };
    const parked = RunEventSchema.parse({ ...base, seq: 7, type: 'run.parked', reason: 'operator' });
    const resumed = RunEventSchema.parse({ ...base, seq: 9, type: 'run.resumed' });

    expect(parked).toMatchObject({ stepId: 'recheck', itemKey: 'MSKU1234565' });
    expect(resumed).toMatchObject({ stepId: 'recheck', itemKey: 'MSKU1234565' });
    expect(RunEventSchema.safeParse({ ...base, seq: 9, type: 'run.resumed', itemKey: '' }).success).toBe(
      false,
    );
  });

  it.each([
    ['an unknown type', { type: 'run.exploded' }, 'type'],
    ['a missing sequence number', { seq: undefined }, 'seq'],
    ['a missing trace id', { traceId: undefined }, 'traceId'],
    ['a cost that is not whole micro-dollars', { costMicroUsd: 0.38 }, 'costMicroUsd'],
    ['a time with an offset', { time: '2026-12-13T11:15:00+01:00' }, 'time'],
  ])('rejects %s', (_name, change, path) => {
    const result = RunEventSchema.safeParse({ ...clone(runEvents[2]), ...change });

    expect(result.success).toBe(false);
    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });

  it('parses the EventBridge envelope and rejects another source', () => {
    const envelope = {
      id: '6a7e8feb-b491-4cf7-a9f1-bf3703467718',
      source: RUN_EVENT_SOURCE,
      'detail-type': RUN_EVENT_DETAIL_TYPE,
      account: '111122223333',
      region: 'us-east-1',
      time: '2026-12-13T10:15:00Z',
      resources: [
        'arn:aws:states:us-east-1:111122223333:stateMachine:bosun-dev-hanse-test-manifest-discrepancy',
      ],
      detail: runEvents[0],
    };

    expect(RunEventEnvelopeSchema.parse(envelope).detail.type).toBe('run.started');
    expect(RunEventEnvelopeSchema.safeParse({ ...envelope, source: 'aws.states' }).success).toBe(false);
  });
});

describe('policy records', () => {
  const policy = {
    policyId: POLICY_ID,
    tenantId: 'hanse',
    title: 'A weight correction that lowers the declared weight needs approval',
    kind: 'custom',
    assurance: 'analysed',
    language: 'cedar',
    text: 'forbid (principal, action == AgentCore::Action::"tms___correctWeight", resource);',
    textHash: HASH_B,
    tools: ['tms___correctWeight'],
    provenance: {
      source: 'tenant',
      sentence: 'A weight correction that lowers the declared weight needs approval.',
    },
    status: 'active',
    activations: [
      {
        environment: 'test',
        mode: 'ENFORCE',
        enginePolicyId: 'p-123',
        activatedAt: NOW,
        activatedBy: 'user-sam',
      },
    ],
    createdAt: NOW,
    updatedAt: NOW,
  };

  it('parses a custom policy with its label and activation', () => {
    expect(PolicyRecordSchema.parse(policy).assurance).toBe('analysed');
  });

  it('rejects a label, a kind or a language outside the fixed sets', () => {
    expect(PolicyRecordSchema.safeParse({ ...policy, assurance: 'proven' }).success).toBe(false);
    expect(PolicyRecordSchema.safeParse({ ...policy, kind: 'override' }).success).toBe(false);
    expect(PolicyRecordSchema.safeParse({ ...policy, language: 'rego' }).success).toBe(false);
  });

  it('records a decision before the policy ids are known', () => {
    const decision = PolicyDecisionRecordSchema.parse({
      decisionId: 'dec-1',
      tenantId: 'hanse',
      environment: 'test',
      runId: RUN_ID,
      stepId: 'post-fees',
      tool: 'tms___postCharge',
      lane: 'step',
      effect: 'deny',
      source: 'policy_engine',
      policyIds: [],
      sessionId: RUN_ID,
      decidedAt: NOW,
    });

    expect(decision.policyIds).toEqual([]);
  });

  it('parses a custom-policy pipeline without a proof result, and with a failed ceiling check', () => {
    const pipeline = {
      pipelineId: 'cp-1',
      tenantId: 'hanse',
      sentence: 'Allow re-weigh fees up to €5,000 per call',
      tools: ['tms___postCharge'],
      ruleClass: 'per_call',
      draftedPolicy: {
        language: 'cedar',
        text: 'permit (...);',
        reading: 'Fees up to €5,000 are allowed per call.',
      },
      draftedProperty: { text: 'forbid (...);', reading: 'No fee above €5,000 is ever allowed.' },
      validationFindings: [],
      confirmations: [],
      state: 'drafted',
      assurance: 'analysed',
      createdBy: 'user-sam',
      createdAt: NOW,
      updatedAt: NOW,
    };
    const blocked = {
      ...pipeline,
      state: 'blocked',
      proof: {
        completedAt: NOW,
        checks: [
          { check: 'never_errors', outcome: 'passed' },
          {
            check: 'within_ceiling',
            outcome: 'failed',
            counterexample: {
              input: { amountMinor: 300000, currency: 'EUR', chargeType: 'REWEIGH_FEE' },
              explanation: 'This €3,000 fee would be allowed, and the pack’s ceiling is €1,000.',
            },
          },
        ],
      },
    };

    expect(CustomPolicyPipelineSchema.parse(pipeline).proof).toBeUndefined();
    expect(CustomPolicyPipelineSchema.parse(blocked).proof?.checks[1]?.outcome).toBe('failed');
    expect(CustomPolicyPipelineSchema.safeParse({ ...pipeline, tools: [] }).success).toBe(false);
  });
});

describe('context and registry', () => {
  const rule = {
    kind: 'rule',
    iri: 'ont:ReweighFeeRule',
    label: 'Re-weigh fee',
    layer: 'extension',
    statement: '€180 once per container per shipment when the declared weight deviates more than 5 %.',
    appliesTo: ['ont:ReweighFee', 'ont:Container'],
    parameters: { feeMinor: 18000, currency: 'EUR', tolerancePct: 5 },
    provenance: {
      document: 'Re-weigh fee policy v2',
      sentence: '€180 per container when the declared weight deviates more than 5 %.',
    },
    review: { state: 'approved', reviewedBy: 'user-carla', reviewedAt: NOW, edited: true },
  };

  it('parses an ontology rule with its source sentence and reviewer', () => {
    const element = OntologyElementSchema.parse(rule);

    expect(element.kind === 'rule' ? element.appliesTo : []).toEqual(['ont:ReweighFee', 'ont:Container']);
  });

  it('rejects an element without provenance, and a relationship without its ends', () => {
    const { provenance: _provenance, ...withoutProvenance } = rule;

    expect(OntologyElementSchema.safeParse(withoutProvenance).success).toBe(false);
    expect(OntologyElementSchema.safeParse({ ...rule, kind: 'relationship' }).success).toBe(false);
    expect(OntologyElementSchema.safeParse({ ...rule, layer: 'tenant' }).success).toBe(false);
  });

  it('parses a context answer with citations and the columns withheld from the persona', () => {
    const answer = ContextAnswerSchema.parse({
      answer: 'The re-weigh fee rule applies: €180 once per container.',
      citations: [{ iri: 'ont:ReweighFeeRule', source: 'Re-weigh fee policy v2' }],
      ref: {
        query: 'What applies when a declared container weight differs from the booking?',
        resultHash: HASH_A,
        ontologyVersion: 'hf-ontology@12',
        asOf: NOW,
        persona: 'ops-junior',
      },
      withheld: ['customer_terms.discount_pct'],
    });

    expect(answer.withheld).toEqual(['customer_terms.discount_pct']);
  });

  it('drops a secret that someone tries to put on a connection', () => {
    const connection = ConnectionSchema.parse({
      connectionId: CONNECTION_ID,
      tenantId: 'hanse',
      environment: 'test',
      type: 'tool_target',
      displayName: 'Sandbox TMS',
      target: 'tms',
      auth: 'oauth_client_credentials',
      hasCredential: true,
      status: 'connected',
      tools: ['tms___getShipment'],
      createdAt: NOW,
      clientSecret: 'should-never-be-here',
    });

    expect(connection.hasCredential).toBe(true);
    expect('clientSecret' in connection).toBe(false);
  });

  it('parses a bundle manifest and rejects a hash of the wrong form', () => {
    const manifest = {
      schemaVersion: 1,
      workflow: 'manifest-discrepancy@1',
      specHash: HASH_A,
      ontologyVersion: 'hf-ontology@12',
      modelIds: ['model-large', 'model-small'],
      parts: {
        stateMachine: HASH_A,
        agents: { 'manifest-extractor@1': HASH_A, 'discrepancy-investigator@1': HASH_B },
        toolBindings: HASH_B,
        policyCandidates: HASH_A,
        evaluation: HASH_B,
      },
    };

    expect(BundleManifestSchema.parse(manifest).parts.agents['manifest-extractor@1']).toBe(HASH_A);
    expect(BundleManifestSchema.safeParse({ ...manifest, specHash: 'ABC' }).error?.issues[0]?.path).toEqual([
      'specHash',
    ]);
    expect(BundleManifestSchema.safeParse({ ...manifest, schemaVersion: 2 }).success).toBe(false);
  });
});
