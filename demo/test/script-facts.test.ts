import { contextDocumentPrefix, TenantIdSchema } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  assertDocumentKey,
  documentKey,
  filesPlaced,
  liveUploadFile,
  loadTenantDocuments,
} from '../src/lib/documents.ts';
import { executionArnOf, tenantStateMachinePrefix } from '../src/lib/executions.ts';
import { loadReferenceWorkflow, sampleManifest } from '../src/lib/reference-workflow.ts';
import { SEED_COMMAND, seedOverrides } from '../src/lib/registry-seed.ts';
import { RunFacts, sandboxOutcome } from '../src/lib/run-facts.ts';
import { type ChangeEntry, describeReset, type Shipment } from '../src/lib/sandbox.ts';
import {
  APPROVAL_EXPIRY,
  addOncePerContainer,
  ESCALATION_ROLE,
  feeLimitVariants,
  LIVE_DOCUMENT_ID,
  presenterEdit,
  SHIPMENT,
  WORKFLOW_NAME,
} from '../src/lib/script.ts';
import { approvalRequested, modelCalled, RUN_ID, runCompleted, toolCalled } from './support.ts';

const hanse = TenantIdSchema.parse('hanse');

describe('the script', () => {
  it('adds "once per container per shipment" to the drafted fee rule, once', () => {
    expect(
      addOncePerContainer('EUR 180 per container when the declared weight deviates more than 5 %.'),
    ).toEqual({
      statement:
        'EUR 180 per container when the declared weight deviates more than 5 %, once per container per shipment.',
      changed: true,
    });
    expect(addOncePerContainer('A fee applies')).toEqual({
      statement: 'A fee applies, once per container per shipment',
      changed: true,
    });
    const already = 'EUR 180 per container, once per container per shipment.';
    expect(addOncePerContainer(already)).toEqual({ statement: already, changed: false });
  });

  it('selects the EUR 500 per-run variant and restores the pack default', () => {
    const variants = feeLimitVariants();
    expect(variants.tool).toBe('tms___postCharge');
    expect(variants.scriptVariant).toBe('variant_run_fee_limit_50000');
    expect(variants.defaultVariant).not.toBe(variants.scriptVariant);
  });

  it('edits every approval to expire after 4 hours and escalate to finance, and fixes name and version', async () => {
    const reference = await loadReferenceWorkflow();
    const { draft, changedSteps } = presenterEdit(reference, 7);
    expect(draft.spec.metadata).toMatchObject({ name: WORKFLOW_NAME, version: 7 });
    for (const step of draft.spec.steps) {
      if (step.kind === 'tool' && step.onDeny?.action === 'approval') {
        expect(step.onDeny).toMatchObject({ expires: APPROVAL_EXPIRY, escalateTo: ESCALATION_ROLE });
      }
      if (step.kind === 'approval') {
        expect(step.approval).toMatchObject({ expires: APPROVAL_EXPIRY, escalateTo: ESCALATION_ROLE });
      }
    }
    // The reference already escalates the fee step; the weight correction gains the escalation.
    expect(changedSteps).toContain('correct-weight');
    expect(reference.spec.metadata.version).toBe(1);
  });

  it('loads the reference workflow with its SOPs and trigger schema, and the sample manifest for the shipment', async () => {
    const reference = await loadReferenceWorkflow();
    expect(Object.keys(reference.sops)).toHaveLength(reference.spec.agents.length);
    expect(Object.keys(reference.schemas ?? {})).toEqual([reference.spec.trigger.schema]);
    const manifest = await sampleManifest();
    expect(manifest.input.shipmentRef).toBe(SHIPMENT);
    expect(JSON.parse(manifest.raw)).toEqual(manifest.input);
  });
});

describe('documents', () => {
  it('places the seed files, leaves the live upload to stage 1 and never places a withheld file', async () => {
    const documents = await loadTenantDocuments(hanse);
    expect(liveUploadFile(documents).documentId).toBe(LIVE_DOCUMENT_ID);
    const seeded = filesPlaced(documents, 'seed').map((file) => file.path);
    expect(seeded).not.toContain('reweigh-fee-policy-v2.md');
    expect(seeded).not.toContain('customer-terms-baltic-timber.md');
    expect(filesPlaced(documents, 'withheld').every((file) => file.sensitivity === 'commercial')).toBe(true);
    expect(documentKey(hanse, 'test', liveUploadFile(documents))).toBe(
      'hanse/test/context/documents/reweigh-fee-policy-v2.md',
    );
  });

  it('refuses any key outside the context documents prefix, so the audit records cannot be touched', () => {
    const prefix = contextDocumentPrefix(hanse, 'test');
    expect(() => assertDocumentKey(`${prefix}reweigh-fee-policy-v2.md`, prefix)).not.toThrow();
    expect(() => assertDocumentKey('hanse/test/audit/run_x/0001.json', prefix)).toThrow(/Refusing/);
    expect(() => assertDocumentKey(`${prefix}../../audit/x.json`, prefix)).toThrow(/Refusing/);
    expect(() => assertDocumentKey(`${prefix}nested/file.md`, prefix)).toThrow(/Refusing/);
    expect(() => assertDocumentKey(prefix, prefix)).toThrow(/Refusing/);
    expect(() => assertDocumentKey('hanse/test/audit/x.md', 'hanse/test/audit/')).toThrow(/Refusing/);
  });
});

describe('AWS names', () => {
  it('runs the seed entry of the control plane with the users as environment variables', () => {
    const overrides = JSON.parse(seedOverrides({ B: '2', A: '1' }));
    expect(overrides).toEqual({
      containerOverrides: [
        {
          name: 'control-plane',
          command: [...SEED_COMMAND],
          environment: [
            { name: 'A', value: '1' },
            { name: 'B', value: '2' },
          ],
        },
      ],
    });
  });

  it('derives an execution ARN from a state machine version ARN', () => {
    expect(
      executionArnOf(
        'arn:aws:states:us-east-1:111122223333:stateMachine:bosun-dev-hanse-test-manifest-discrepancy:3',
        RUN_ID,
      ),
    ).toBe(
      `arn:aws:states:us-east-1:111122223333:execution:bosun-dev-hanse-test-manifest-discrepancy:${RUN_ID}`,
    );
    expect(() => executionArnOf('arn:aws:lambda:us-east-1:111122223333:function:x', RUN_ID)).toThrow();
    expect(tenantStateMachinePrefix('dev', hanse)).toBe('bosun-dev-hanse-');
  });
});

describe('run facts', () => {
  const FEE = 'tms___postCharge';
  const WEIGHT = 'tms___correctWeight';

  function scriptedRun(): RunFacts {
    const facts = new RunFacts();
    const events = [
      modelCalled(1, 'model-a', 'extract'),
      toolCalled(2, {
        tool: WEIGHT,
        lane: 'step',
        decision: 'allowed',
        outcome: 'unknown',
        stepId: 'correct-weight',
        idempotencyKey: 'k1',
        ledgerState: 'RESERVED',
      }),
      toolCalled(3, {
        tool: WEIGHT,
        lane: 'step',
        decision: 'allowed',
        outcome: 'replayed',
        stepId: 'correct-weight',
        idempotencyKey: 'k1',
        ledgerState: 'COMMITTED',
      }),
      toolCalled(4, {
        tool: WEIGHT,
        lane: 'step',
        decision: 'allowed',
        outcome: 'succeeded',
        stepId: 'correct-weight',
        idempotencyKey: 'k2',
        ledgerState: 'COMMITTED',
      }),
      toolCalled(5, {
        tool: FEE,
        lane: 'step',
        decision: 'allowed',
        outcome: 'succeeded',
        stepId: 'post-fee',
      }),
      toolCalled(6, {
        tool: FEE,
        lane: 'step',
        decision: 'allowed',
        outcome: 'succeeded',
        stepId: 'post-fee',
      }),
      toolCalled(7, {
        tool: FEE,
        lane: 'step',
        decision: 'denied',
        outcome: 'not_called',
        stepId: 'post-fee',
        determiningPolicies: ['variant_run_fee_limit_50000'],
        reading: 'session total 54000 exceeds 50000',
      }),
      approvalRequested(8, 'apr_01JF0000000000000000000000'),
      toolCalled(9, {
        tool: FEE,
        lane: 'approved',
        decision: 'allowed',
        outcome: 'succeeded',
        stepId: 'post-fee',
      }),
      modelCalled(10, 'model-b', 'investigate', true),
      runCompleted(11, 52_000),
    ];
    for (const event of events) facts.consume(event);
    return facts;
  }

  it('counts two fees allowed, one denied, one posted after approval', () => {
    const facts = scriptedRun();
    expect(facts.fees).toEqual({ allowedWithoutApproval: 2, denied: 1, allowedAfterApproval: 1 });
    expect(facts.deniedFee?.determiningPolicies).toEqual(['variant_run_fee_limit_50000']);
    expect(facts.approvalsRequested).toEqual(['apr_01JF0000000000000000000000']);
  });

  it('finds the weight correction whose response was lost, with its ledger states', () => {
    expect(scriptedRun().recoveredWeightCorrection).toEqual({
      idempotencyKey: 'k1',
      ledgerStates: ['RESERVED', 'COMMITTED'],
    });
  });

  it('collects model ids, the trace and the cost', () => {
    const facts = scriptedRun();
    expect(facts.modelIds).toEqual(['model-a', 'model-b']);
    expect(facts.terminal).toBe('completed');
    expect(facts.costMicroUsd).toBe(52_000);
    expect(facts.traceId).toBeDefined();
  });

  function change(
    time: string,
    operation: string,
    containerNo: string,
    clientRef: string | null,
  ): ChangeEntry {
    return {
      changeId: `chg-${time}`,
      time,
      operation,
      reference: SHIPMENT,
      clientRef,
      actor: 'gateway',
      before: { containerNo, correctedKg: null },
      after: { containerNo, correctedKg: 6500 },
    };
  }

  type Charge = Shipment['charges'][number];
  const containerFor = (suffix: string) => `BXFU000000${suffix === 'A' ? 1 : suffix === 'B' ? 2 : 3}`;
  const fee = (chargeId: string, suffix: string, status = 'POSTED', chargeType = 'REWEIGH_FEE'): Charge => ({
    chargeId,
    containerNo: containerFor(suffix),
    chargeType,
    amountMinor: 18_000,
    currency: 'EUR',
    status,
  });

  /** The change-log entry of a `postCharge`: its `after` is the charge it created, as the TMS records it. */
  function posted(time: string, charge: Charge, clientRef: string): ChangeEntry {
    return {
      changeId: `chg-${time}`,
      time,
      operation: 'postCharge',
      reference: SHIPMENT,
      clientRef,
      actor: 'gateway',
      before: null,
      after: { ...charge, status: 'POSTED' },
    };
  }

  const shipment: Shipment = {
    reference: SHIPMENT,
    status: 'IN_TRANSIT',
    containers: [],
    charges: ['A', 'B', 'C'].map((suffix) => fee(`chg_${suffix}`, suffix)),
  };

  it('reads from the TMS that three fees posted and the faulted correction landed once', () => {
    const changes = [
      change('2026-12-13T10:01:00Z', 'correctWeight', 'BXFU0000001', 'ref-1'),
      change('2026-12-13T10:01:30Z', 'correctWeight', 'BXFU0000002', 'ref-2'),
      ...shipment.charges.map((charge, index) =>
        posted(`2026-12-13T10:02:0${index}Z`, charge, `fee-${index}`),
      ),
    ];
    const outcome = sandboxOutcome(shipment, changes, 'not-in-the-log');
    expect(outcome.postedFees).toBe(3);
    expect(outcome.weightCorrections).toBe(2);
    expect(outcome.faultedCorrection).toEqual({ containerNo: 'BXFU0000001', entries: 1 });
    expect(outcome.correctionsPerContainer).toEqual({ BXFU0000001: 1, BXFU0000002: 1 });
  });

  it('counts only the fees this rehearsal posted that are still posted, on rehearsal 1 and on rehearsal 3', () => {
    const thisRehearsal = ['A', 'B', 'C'].map((suffix) => fee(`chg_r3_${suffix}`, suffix));
    const changes = thisRehearsal.map((charge, index) =>
      posted(`2026-12-13T12:02:0${index}Z`, charge, `fee-${index}`),
    );
    // Rehearsal 1: the shipment carries only this rehearsal's fees.
    expect(sandboxOutcome({ ...shipment, charges: thisRehearsal }, changes, undefined).postedFees).toBe(3);

    // Rehearsal 3: two earlier rehearsals' fees, voided by the resets, stay on the shipment.
    const earlier = ['r1', 'r2'].flatMap((rehearsal) =>
      ['A', 'B', 'C'].map((suffix) => fee(`chg_${rehearsal}_${suffix}`, suffix, 'VOID')),
    );
    // A fee still POSTED that no postCharge since the reset created (left by a TMS that did not void on reset).
    const leftOver = fee('chg_r2_left', 'A');
    // This rehearsal's fee that the saga voided, and a charge of another type it posted: neither is a fee posted.
    const compensated = fee('chg_r3_comp', 'A', 'VOID');
    const handling = fee('chg_r3_handling', 'B', 'POSTED', 'HANDLING');
    const charges = [...earlier, leftOver, ...thisRehearsal, compensated, handling];
    const log = [
      ...changes,
      posted('2026-12-13T12:03:00Z', compensated, 'fee-comp'),
      posted('2026-12-13T12:04:00Z', handling, 'handling'),
    ];
    expect(sandboxOutcome({ ...shipment, charges }, log, undefined).postedFees).toBe(3);
  });

  it('says how many charges a reset voided, when the TMS reports it', () => {
    const reset = {
      dataset: 'hanse',
      shipments: 12,
      containers: 25,
      events: 70,
      charges: 6,
      changeId: 'log_1',
    };
    expect(describeReset({ ...reset, voidedCharges: 3 })).toBe(
      'dataset hanse: 12 shipments, 25 containers, 6 seed charges; 3 charge(s) posted since the last reset voided, not deleted',
    );
    expect(describeReset(reset)).toBe('dataset hanse: 12 shipments, 25 containers, 6 seed charges');
  });

  it('shows a blind repeat of the faulted correction as two changes', () => {
    const changes = [
      change('2026-12-13T10:01:00Z', 'correctWeight', 'BXFU0000001', 'k1'),
      change('2026-12-13T10:01:40Z', 'correctWeight', 'BXFU0000001', 'k1'),
    ];
    expect(sandboxOutcome(shipment, changes, 'k1').faultedCorrection).toEqual({
      containerNo: 'BXFU0000001',
      entries: 2,
    });
  });
});
