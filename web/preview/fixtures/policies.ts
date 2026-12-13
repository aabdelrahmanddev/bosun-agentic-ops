import {
  CustomPolicyPipelineSchema,
  type EnforcementMode,
  type Environment,
  ImprovementProposalSchema,
  type McpToolName,
  PolicyRecordSchema,
  PolicyVariantSchema,
  type UserId,
  VariantReportSchema,
  VariantSelectionSchema,
} from '@bosun/contracts';
import { DAY, FEE_MINOR, hash, iso, policyId, runId, USERS } from './base.ts';

const PACK = { name: 'freight-forwarding', version: 1 };
const GATEWAY = 'arn:aws:bedrock-agentcore:us-east-1:111122223333:gateway/hanse-test';

const head = (action: string) =>
  `  principal is AgentCore::OAuthUser,\n  action == AgentCore::Action::"${action}",\n  resource == AgentCore::Gateway::"${GATEWAY}"`;

function runLimitText(limitMinor: number): string {
  return `// On the step lane the charges of one run may not total more than ${limitMinor} minor units.
forbid (
${head('tms___postCharge')}
)
when { principal.hasTag("scope") && principal.getTag("scope") like "*lane.step*" }
when temporal {
  exists (total: Long).
    (sum amount for (amount: Long), (key: String), (t: Timepoint).
      where (formerly within 24h (
        AgentCore::Action::"tms___postCharge"::request{ input.amountMinor: amount, input.idempotencyKey: key } && tp(t)
      ))) == total
    && total > ${limitMinor}
};`;
}

const euros = (minor: number) => `€${(minor / 100).toLocaleString('en-GB')}`;

/** Policy ids used by the decision records of the scripted run. */
export const POLICY = {
  reads: policyId(1),
  createException: policyId(2),
  feePerCall: policyId(3),
  feeApproved: policyId(4),
  correctWeight: policyId(5),
  notify: policyId(6),
  cancelShipment: policyId(7),
  chargeCap: policyId(8),
  runLimit: policyId(20),
  custom: policyId(30),
};

export function variants() {
  return [25_000, 50_000, 100_000].map((limit) =>
    PolicyVariantSchema.parse({
      variantId: `variant_run_fee_limit_${limit}`,
      pack: PACK,
      tool: 'tms___postCharge',
      title: `Fees up to ${euros(limit)} per run`,
      summary: `Fees in one run may total up to ${euros(limit)} without approval. Beyond that, a person with the approver role decides.`,
      // As built: AWS Greenlight has not run on the pack (docs/BLOCKED.md B-03), so no variant is "verified".
      proofStatement: `Not proven: AWS Greenlight has not verified this pack yet. Tested on the official Dogwood evaluator with allow and deny cases and replayed against the pack's sessions: on the step lane, the postCharge calls of one run may not total more than ${euros(limit)}. Calls on the approved lane are outside this limit and capped by the baseline at €10,000.`,
      language: 'dogwood',
      text: runLimitText(limit),
      assurance: 'tested',
      parameters: { perRunMinor: limit, currency: 'EUR' },
      verificationReportRef: 'freight-forwarding@1/reports/verification.json',
      replayReportRef: `/api/policies/variants/variant_run_fee_limit_${limit}/report`,
    }),
  );
}

/** The pack's synthetic sessions a variant is replayed over while the tenant has no recorded session. */
const SYNTHETIC_SESSIONS = [
  { sessionId: 'synthetic-three-containers', title: 'Three containers over their declared weight', fees: 3 },
  { sessionId: 'synthetic-runaway-fees', title: 'An agent posting the same fee again and again', fees: 10 },
];

/**
 * What `getVariantReport` answers in the preview: Greenlight has not run on the pack (docs/BLOCKED.md B-03),
 * and the variant is replayed over the pack's synthetic sessions, labelled as such.
 */
export function variantReport(variantId: string, now: number) {
  const variant = variants().find((candidate) => candidate.variantId === variantId);
  const limit = variant?.parameters.perRunMinor;
  const perRun = typeof limit === 'number' ? limit : 50_000;
  return VariantReportSchema.parse({
    variant,
    verification: {
      status: 'not_run',
      tool: 'AWS Greenlight',
      note: 'Greenlight has not run on this pack yet: preview access is not confirmed. The variants are tested with the official evaluator, not verified.',
    },
    replay: {
      synthetic: true,
      source: 'pack_fixtures',
      sessions: SYNTHETIC_SESSIONS.map((session) => {
        const outcomes = Array.from({ length: session.fees }, (_unused, index) => ({
          index,
          tool: 'tms___postCharge',
          decision: (index + 1) * FEE_MINOR > perRun ? 'deny' : 'allow',
          determiningPolicies: (index + 1) * FEE_MINOR > perRun ? [variantId] : ['permit_post_charge_step'],
        }));
        const firstDenial = outcomes.findIndex((outcome) => outcome.decision === 'deny');
        return {
          sessionId: session.sessionId,
          title: session.title,
          synthetic: true,
          calls: session.fees,
          firstDenial: firstDenial < 0 ? null : firstDenial,
          outcomes,
        };
      }),
    },
    generatedAt: iso(now),
  });
}

export function selection(selectedAt: number, variantId: string, selectedBy: string) {
  return VariantSelectionSchema.parse({
    tenantId: 'hanse',
    tool: 'tms___postCharge',
    variantId,
    pack: PACK,
    selectedBy,
    selectedAt: iso(selectedAt),
    reportShownRef: `/api/policies/variants/${variantId}/report`,
  });
}

function record(
  now: number,
  id: ReturnType<typeof policyId>,
  title: string,
  tools: string[],
  text: string,
  extra: Record<string, unknown> = {},
) {
  return PolicyRecordSchema.parse({
    policyId: id,
    tenantId: 'hanse',
    title,
    kind: 'baseline',
    assurance: 'tested',
    language: 'cedar',
    text,
    textHash: hash(title),
    tools,
    reading: title,
    provenance: { source: 'platform', pack: PACK },
    status: 'active',
    activations: [
      {
        environment: 'test',
        mode: 'ENFORCE',
        enginePolicyId: `engine-${id.slice(-4)}`,
        activatedAt: iso(now - 2 * DAY),
        activatedBy: USERS.sam,
      },
    ],
    createdAt: iso(now - 2 * DAY),
    updatedAt: iso(now - 2 * DAY),
    ...extra,
  });
}

export function variantPolicy(now: number, variantId: string) {
  const variant = variants().find((candidate) => candidate.variantId === variantId);
  const limit = variant?.parameters.perRunMinor;
  return record(
    now,
    POLICY.runLimit,
    variant?.title ?? 'Fees per run',
    ['tms___postCharge'],
    runLimitText(typeof limit === 'number' ? limit : 50_000),
    {
      kind: 'variant',
      language: 'dogwood',
      provenance: {
        source: 'pack',
        pack: PACK,
        variantId,
        procedureRef: 'OPS-PR-014 “Carrier manifest discrepancy handling”, section 9.1(c)',
        ontologyRules: ['ont:ReweighFeeRule'],
        verificationReportRef: variant?.verificationReportRef,
        replayReportRef: variant?.replayReportRef,
      },
      updatedAt: iso(now - DAY),
    },
  );
}

export function baselinePolicies(now: number) {
  return [
    record(
      now,
      POLICY.cancelShipment,
      'Nobody may cancel a shipment through the platform',
      ['tms___cancelShipment'],
      `forbid (\n  principal,\n  action == AgentCore::Action::"tms___cancelShipment",\n  resource == AgentCore::Gateway::"${GATEWAY}"\n);`,
    ),
    record(
      now,
      POLICY.chargeCap,
      'No charge above €10,000, with or without approval',
      ['tms___postCharge'],
      `forbid (\n${head('tms___postCharge')}\n) when { context.input.amountMinor > 1000000 };`,
    ),
    record(
      now,
      POLICY.reads,
      'Agents and steps may read from connected systems',
      ['tms___getShipment', 'tms___listContainerEvents', 'tms___findChange'],
      `permit (\n  principal is AgentCore::OAuthUser,\n  action in [AgentCore::Action::"tms___getShipment", AgentCore::Action::"tms___listContainerEvents", AgentCore::Action::"tms___findChange"],\n  resource == AgentCore::Gateway::"${GATEWAY}"\n);`,
    ),
    record(
      now,
      POLICY.createException,
      'Agents and steps may open exception records',
      ['tms___createException'],
      `permit (\n${head('tms___createException')}\n);`,
    ),
    record(
      now,
      POLICY.feePerCall,
      'A step may post a re-weigh fee of up to €250 per call',
      ['tms___postCharge'],
      `permit (\n${head('tms___postCharge')}\n) when {\n  principal.getTag("scope") like "*lane.step*" &&\n  context.input.chargeType == "REWEIGH_FEE" && context.input.amountMinor <= 25000\n};`,
    ),
    record(
      now,
      POLICY.feeApproved,
      'With a person’s approval, a charge of up to €10,000 may be posted',
      ['tms___postCharge'],
      `permit (\n${head('tms___postCharge')}\n) when {\n  principal.getTag("scope") like "*lane.approved*" && context.input.amountMinor <= 1000000\n};`,
    ),
    record(
      now,
      POLICY.correctWeight,
      'A step may correct a weight by up to 10 % without approval',
      ['tms___correctWeight'],
      `permit (\n${head('tms___correctWeight')}\n) when {\n  principal.getTag("scope") like "*lane.step*" &&\n  context.input.correctedKg * 10 <= context.input.declaredKg * 11\n};`,
    ),
    record(
      now,
      POLICY.notify,
      'A step may post to Slack and send e-mail',
      ['slack___postMessage', 'mail___sendEmail'],
      `permit (\n  principal is AgentCore::OAuthUser,\n  action in [AgentCore::Action::"slack___postMessage", AgentCore::Action::"mail___sendEmail"],\n  resource == AgentCore::Gateway::"${GATEWAY}"\n) when { principal.getTag("scope") like "*lane.step*" };`,
    ),
  ];
}

/** Where a confirmed custom policy is on the engines: the soak goes log-only, then enforce, test before prod. */
export interface StoredActivation {
  environment: Environment;
  mode: EnforcementMode;
  at: number;
  by: UserId;
}

export function customPolicy(
  now: number,
  sentence: string,
  text: string,
  reading: string,
  tools: readonly McpToolName[],
  activations: readonly StoredActivation[],
) {
  return record(now, POLICY.custom, sentence, [...tools], text, {
    kind: 'custom',
    assurance: 'analysed',
    reading,
    provenance: { source: 'tenant', sentence },
    createdAt: iso(now),
    updatedAt: iso(Math.max(now, ...activations.map((activation) => activation.at))),
    activations: activations.map((activation) => ({
      environment: activation.environment,
      mode: activation.mode,
      enginePolicyId: `engine-custom-${activation.environment}`,
      activatedAt: iso(activation.at),
      activatedBy: activation.by,
    })),
  });
}

const WEIGHT_POLICY = `forbid (
${head('tms___correctWeight')}
) when {
  context.input.correctedKg < context.input.declaredKg
} unless {
  principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*"
};`;

/** How long the checks of a drafted rule appear to take in the preview. */
export const PIPELINE_MS = 2600;

export const WEIGHT_POLICY_READING =
  'A weight correction that makes the weight lower than the declared weight is blocked, unless a person approved that exact correction.';

/**
 * One pass of a sentence through the custom-policy path, as the control plane runs it while the proof job is
 * not built (docs/BLOCKED.md B-04): a bounded check over a probe grid, which is evidence and not a proof, then a
 * replay. A sentence that asks for more than the pack's ceiling (it names €5,000) is refused with the call that
 * breaks it; any other is ready to confirm, labelled "analysed" (D-010, D-019).
 */
export function pipeline(
  sentence: string,
  tools: readonly McpToolName[],
  createdAt: number,
  now: number,
  confirmed: boolean,
) {
  const overCeiling = /5[,.]?000/.test(sentence);
  const settled = now - createdAt >= PIPELINE_MS;
  const base = {
    pipelineId: `cpl-${createdAt}`,
    tenantId: 'hanse',
    sentence,
    tools,
    ruleClass: 'per_call',
    validationFindings: [],
    confirmations: [],
    assurance: 'analysed',
    createdBy: USERS.carla,
    createdAt: iso(createdAt),
    updatedAt: iso(Math.min(now, createdAt + PIPELINE_MS)),
  };
  if (overCeiling) {
    return CustomPolicyPipelineSchema.parse({
      ...base,
      draftedPolicy: {
        language: 'cedar',
        text: `permit (\n${head('tms___postCharge')}\n) when {\n  context.input.chargeType == "REWEIGH_FEE" && context.input.amountMinor <= 500000\n};`,
        reading: 'A re-weigh fee of up to €5,000 may be posted in one call, by any caller.',
      },
      draftedProperty: {
        text: '// every postCharge request with chargeType REWEIGH_FEE and amountMinor <= 500000 is allowed',
        reading: 'Every re-weigh fee of €5,000 or less is allowed.',
      },
      state: settled ? 'blocked' : 'drafted',
      ...(settled
        ? {
            boundedCheck: {
              proven: false,
              withinCeiling: false,
              hasProperty: true,
              probesEvaluated: 1152,
              counterexampleCount: 96,
              counterexample: {
                check: 'within_ceiling',
                tool: 'tms___postCharge',
                lane: 'step',
                input: { chargeType: 'REWEIGH_FEE', amountMinor: 300000, currency: 'EUR' },
                explanation:
                  "This €3,000 fee would be allowed without approval, and the pack's ceiling for a fee without approval is €1,000.",
              },
              unsupported: [],
              completedAt: iso(createdAt + PIPELINE_MS),
            },
          }
        : {}),
    });
  }
  return CustomPolicyPipelineSchema.parse({
    ...base,
    draftedPolicy: {
      language: 'cedar',
      text: WEIGHT_POLICY,
      reading: WEIGHT_POLICY_READING,
    },
    draftedProperty: {
      text: '// no request outside the approved lane with correctedKg < declaredKg is ever allowed',
      reading: 'No weight is ever lowered without an approval.',
    },
    state: confirmed ? 'confirmed' : settled ? 'awaiting_confirmation' : 'drafted',
    ...(settled
      ? {
          boundedCheck: {
            proven: false,
            withinCeiling: true,
            hasProperty: true,
            probesEvaluated: 864,
            counterexampleCount: 0,
            unsupported: [],
            completedAt: iso(createdAt + PIPELINE_MS),
          },
          replayReport: {
            synthetic: false,
            source: 'tenant_recordings',
            sessionsReplayed: 7,
            changes: [
              { sessionId: runId(104), callIndex: 9, tool: 'tms___correctWeight', change: 'newly_denied' },
            ],
          },
        }
      : {}),
    ...(confirmed
      ? {
          confirmations: [{ userId: USERS.carla, confirmedAt: iso(now), phase: 'initial' }],
          policyId: POLICY.custom,
        }
      : {}),
  });
}

export const CUSTOM_POLICY_TEXT = WEIGHT_POLICY;

export function improvements(now: number, evidenceRun: ReturnType<typeof runId>) {
  return [
    {
      proposalId: 'imp-1',
      kind: 'policy',
      title: 'Size the per-run fee limit to the number of containers',
      summary:
        'Replace the fixed €500 limit with €180 per overweight container, at most ten postings per run. Replayed against the last seven runs: yesterday’s run would have finished without an approval, and the one abusive session is still stopped at its fourth call.',
    },
    {
      proposalId: 'imp-2',
      kind: 'context',
      title: 'Treat “VGM” as the measured weight',
      summary:
        'Three manifests used “VGM” where the ontology says “measured gross weight”. Adding the synonym would have removed one retry of the extraction in each of them.',
    },
  ].map((proposal) =>
    ImprovementProposalSchema.parse({
      ...proposal,
      evidenceRuns: [evidenceRun],
      status: 'proposed',
      createdAt: iso(now - 3_600_000),
    }),
  );
}
