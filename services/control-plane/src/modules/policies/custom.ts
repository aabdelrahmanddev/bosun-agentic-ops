import {
  type BoundedCheck,
  BoundedCheckSchema,
  type CustomPolicyPipeline,
  CustomPolicyPipelineSchema,
  type EnforcementMode,
  type Environment,
  JsonObjectSchema,
  JsonSchemaSchema,
  type McpToolName,
  type PolicyRecord,
  type ReplayReport,
  type TenantId,
  type ValidationFinding,
} from '@bosun/contracts';
import { probePrincipals, toSessionCalls } from '@bosun/policies';
import {
  type CeilingCheck,
  checkProperty,
  checkWithinCeiling,
  type Finding,
  init as initPolicyKit,
  type PolicyDoc,
  renderTemplate,
  replayDiff,
  validatePolicySet,
} from '@bosun/policy-kit';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId } from '../../lib/ids.ts';
import { generateFor, parseModelOutput } from '../../lib/model-usage.ts';
import { conflict, invalid, notFound } from '../common.ts';
import { toolDescriptor } from '../connections/catalogue.ts';
import { ensurePolicy, loadPolicies, upsertActivation } from './repository.ts';
import type { PoliciesService } from './service.ts';

/**
 * A custom policy of one tenant (SYSTEM_DESIGN.md section 6.6, TD-24; D-010, D-019):
 *   sentence → the model drafts the policy and, in a separate call that does not see it, the property the
 *   sentence asks for, each with a plain reading → validation against the gateway schema → a bounded check that
 *   the tenant's own policies with the candidate stay inside the pack's ceiling, and that the property holds →
 *   replay against recorded sessions → a person confirms both readings → log-only soak on test → enforce.
 * The bounded check evaluates a probe grid; it is not a proof, so the label is `analysed`, never
 * `proven_per_call`. Nothing reaches a policy engine before both readings are confirmed.
 */

const PolicyDraftSchema = z.object({
  ruleClass: z.enum(['per_call', 'sequence']),
  text: z.string().min(1).max(10_000),
  reading: z.string().min(1).max(2000),
});
const PropertyDraftSchema = z.object({
  text: z.string().min(1).max(10_000),
  reading: z.string().min(1).max(2000),
});

const POLICY_OUTPUT = JsonSchemaSchema.parse({
  type: 'object',
  additionalProperties: false,
  required: ['ruleClass', 'text', 'reading'],
  properties: {
    ruleClass: {
      enum: ['per_call', 'sequence'],
      description: 'per_call when one call decides the rule; sequence when it depends on earlier calls.',
    },
    text: { type: 'string', description: 'One Cedar policy statement.' },
    reading: {
      type: 'string',
      description: 'What the policy does, in plain language, for the person who asked.',
    },
  },
});

const PROPERTY_OUTPUT = JsonSchemaSchema.parse({
  type: 'object',
  additionalProperties: false,
  required: ['text', 'reading'],
  properties: {
    text: {
      type: 'string',
      description: 'One Cedar forbid statement describing requests that must never be allowed.',
    },
    reading: { type: 'string', description: 'What the property forbids, in plain language.' },
  },
});

const CONVENTIONS = [
  'Conventions of the policy engine:',
  '- principal is AgentCore::OAuthUser; the caller lane is the tag "scope": "lane.agent", "lane.step" or "lane.approved".',
  '- action == AgentCore::Action::"<target>___<tool>", the tool names given.',
  '- resource == AgentCore::Gateway::"{{gatewayArn}}", with the placeholder written exactly like that.',
  '- the call arguments are context.input.<field>; amounts are integers in minor units (EUR 1.00 is 100).',
  '- a rule that requires approval is a forbid with `unless { principal.hasTag("scope") && principal.getTag("scope") like "*lane.approved*" }`.',
].join('\n');

const POLICY_SYSTEM =
  'You translate a company rule into one Cedar policy for an AWS AgentCore Gateway policy engine. ' +
  'Write exactly what the sentence asks, nothing broader, and a plain reading of what you wrote. ' +
  `${CONVENTIONS}`;

const PROPERTY_SYSTEM =
  'You state, as one Cedar forbid statement, which tool calls a company rule says must never be allowed, ' +
  'so that a separately written policy can be checked against it. Do not write the policy itself. ' +
  `${CONVENTIONS}`;

function findingKind(finding: Finding): ValidationFinding['kind'] {
  const message = finding.message.toLowerCase();
  if (message.includes('permissive')) return 'overly_permissive';
  if (message.includes('restrictive')) return 'overly_restrictive';
  if (message.includes('ineffective') || message.includes('never')) return 'ineffective';
  return 'schema';
}

function formatMoney(input: Record<string, unknown>): string | undefined {
  const amount = input.amountMinor;
  const currency = input.currency;
  if (typeof amount !== 'number' || typeof currency !== 'string') return undefined;
  const major = (amount / 100).toLocaleString('en-GB', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${currency} ${major}`;
}

function laneOf(tags: Readonly<Record<string, string>>): string {
  const scope = tags.scope ?? '';
  return /lane\.(\w+)/.exec(scope)?.[1] ?? 'no lane';
}

function counterexampleOf(
  check: CeilingCheck,
  kind: 'within_ceiling' | 'has_property',
): BoundedCheck['counterexample'] {
  const [first] = [...check.counterexamples, ...check.candidateErrors];
  if (first === undefined) return undefined;
  const input = JsonObjectSchema.parse(first.request.input);
  const lane = laneOf(first.request.principal.tags);
  const money = formatMoney(input);
  const subject = `${first.request.action}${money === undefined ? '' : ` with ${money}`} on the ${lane} lane`;
  return {
    check: kind,
    tool: first.request.action,
    lane,
    input,
    explanation:
      kind === 'within_ceiling'
        ? `The tenant's policies with this one allow ${subject}; the pack's ceiling does not.`
        : `The tenant's policies with this one allow ${subject}, which the drafted property forbids.`,
  };
}

export class CustomPolicyService {
  readonly #deps: Deps;
  readonly #policies: PoliciesService;

  constructor(deps: Deps, policies: PoliciesService) {
    this.#deps = deps;
    this.#policies = policies;
  }

  async get(auth: AuthContext, pipelineId: string): Promise<CustomPolicyPipeline> {
    const pipeline = await this.#load(auth.tenant.tenantId, pipelineId);
    if (pipeline === undefined) throw notFound('The custom policy');
    return pipeline;
  }

  async #load(tenantId: TenantId, pipelineId: string): Promise<CustomPolicyPipeline | undefined> {
    const row = await this.#deps.db.tenant(tenantId, (sql) =>
      sql.maybe(
        z.object({ record: CustomPolicyPipelineSchema }),
        'SELECT record FROM custom_policy_pipelines WHERE pipeline_id = $1',
        [pipelineId],
      ),
    );
    return row?.record;
  }

  async #save(pipeline: CustomPolicyPipeline): Promise<void> {
    await this.#deps.db.tenant(pipeline.tenantId, (sql) =>
      sql.exec(
        `INSERT INTO custom_policy_pipelines (tenant_id, pipeline_id, state, record) VALUES ($1, $2, $3, $4)
         ON CONFLICT (pipeline_id) DO UPDATE SET state = EXCLUDED.state, record = EXCLUDED.record, updated_at = now()`,
        [pipeline.tenantId, pipeline.pipelineId, pipeline.state, JSON.stringify(pipeline)],
      ),
    );
  }

  /** Drafts, validates, checks and replays a custom policy. Nothing is applied to an engine here. */
  async draft(
    auth: AuthContext,
    request: { sentence: string; tools: McpToolName[] },
    signal: AbortSignal,
  ): Promise<{ pipeline: CustomPolicyPipeline; modelId: string }> {
    const tenantId = auth.tenant.tenantId;
    const pack = this.#policies.pack;
    const descriptors = request.tools.map((tool) => {
      const descriptor = toolDescriptor(tool);
      if (descriptor === undefined || !pack.schema.tools.some((spec) => spec.name === tool)) {
        throw invalid(`The gateway has no tool "${tool}".`);
      }
      return descriptor;
    });
    await initPolicyKit();
    const now = () => this.#deps.clock.now();
    const toolText = descriptors
      .map(
        (tool) => `${tool.mcpName}: ${tool.description}\nInput schema: ${JSON.stringify(tool.inputSchema)}`,
      )
      .join('\n\n');
    const prompt = `Rule: "${request.sentence}"\n\nTools:\n${toolText}`;
    // Two calls, and the second does not see the first's answer: the property must come from the sentence alone,
    // or checking the policy against it would only check the model against itself.
    const policyResponse = await generateFor(this.#deps.db, this.#deps.ports.model, tenantId, now, {
      role: 'agent',
      purpose: 'draft-custom-policy',
      system: POLICY_SYSTEM,
      prompt,
      output: {
        name: 'write_policy',
        description: 'The Cedar policy and its plain reading.',
        schema: POLICY_OUTPUT,
      },
      maxTokens: 2000,
      signal,
    });
    const propertyResponse = await generateFor(this.#deps.db, this.#deps.ports.model, tenantId, now, {
      role: 'agent',
      purpose: 'draft-custom-property',
      system: PROPERTY_SYSTEM,
      prompt,
      output: {
        name: 'write_property',
        description: 'The Cedar forbid property and its reading.',
        schema: PROPERTY_OUTPUT,
      },
      maxTokens: 2000,
      signal,
    });
    const drafted = parseModelOutput(PolicyDraftSchema, policyResponse);
    const property = parseModelOutput(PropertyDraftSchema, propertyResponse);
    const pipelineId = newId('cpp', now());
    const started = now().toISOString();

    const findings: ValidationFinding[] = [];
    if (!drafted.text.includes('{{gatewayArn}}') || !property.text.includes('{{gatewayArn}}')) {
      findings.push({
        kind: 'schema',
        message: 'The draft must name the gateway through the {{gatewayArn}} placeholder.',
      });
    }
    if (drafted.ruleClass === 'sequence') {
      findings.push({
        kind: 'schema',
        message:
          'This rule depends on earlier calls. Sequence rules are drafted in the pack studio, not here.',
      });
    }
    const gatewayArn = await this.#deps.ports.policyAdmin.gatewayArn({
      tenantId,
      environment: 'test',
      signal,
    });
    const candidate: PolicyDoc = {
      id: pipelineId,
      language: 'cedar',
      kind: 'custom',
      label: 'analysed',
      text: renderTemplate(drafted.text, { gatewayArn }),
    };
    const propertyDoc: PolicyDoc = {
      id: `${pipelineId}_property`,
      language: 'cedar',
      kind: 'property',
      label: 'analysed',
      text: renderTemplate(property.text, { gatewayArn }),
    };
    const validation = [
      ...validatePolicySet([candidate], pack.schema),
      ...validatePolicySet([propertyDoc], pack.schema),
    ];
    for (const finding of validation)
      findings.push({ kind: findingKind(finding), message: finding.message.slice(0, 1000) });
    const blockedByValidation =
      validation.some((finding) => finding.severity === 'error') || findings.some((f) => f.kind === 'schema');

    let boundedCheck: BoundedCheck | undefined;
    let replayReport: ReplayReport | undefined;
    if (!blockedByValidation) {
      // D-019: the ceiling check covers the tenant's own policies (permits, variants, its other custom policies)
      // and the candidate, without the platform baseline, whose forbids would hide a permit that is too broad.
      const tenantSet = await this.#policies.enforcedSet(tenantId, 'test', gatewayArn, {
        includeBaseline: false,
      });
      const enforced = await this.#policies.enforcedSet(tenantId, 'test', gatewayArn, {
        includeBaseline: true,
      });
      const probes = { resource: gatewayArn, principals: probePrincipals() };
      const rendered = pack.render(gatewayArn);
      const ceiling = checkWithinCeiling([...tenantSet, candidate], rendered.ceiling, pack.schema, probes);
      const holds = checkProperty([...enforced, candidate], propertyDoc, pack.schema, probes);
      const unsupported = [...ceiling.unsupported, ...holds.unsupported].map(
        (entry) => `${entry.policyId}: ${entry.reason}`,
      );
      boundedCheck = BoundedCheckSchema.parse({
        proven: false,
        withinCeiling: ceiling.within,
        hasProperty: holds.within,
        probesEvaluated: ceiling.probesEvaluated + holds.probesEvaluated,
        counterexampleCount: ceiling.counterexampleCount + holds.counterexampleCount,
        counterexample: !ceiling.within
          ? counterexampleOf(ceiling, 'within_ceiling')
          : !holds.within
            ? counterexampleOf(holds, 'has_property')
            : undefined,
        unsupported,
        completedAt: now().toISOString(),
      });
      if (ceiling.within && holds.within) {
        const replay = await this.#policies.replaySessions(tenantId, 'test', signal);
        const changes = replay.sessions.flatMap((session) =>
          replayDiff(
            toSessionCalls(session, gatewayArn),
            enforced,
            [...enforced, candidate],
            pack.schema,
          ).changes.map((change) => ({
            sessionId: session.id,
            callIndex: change.index,
            tool: change.call.action,
            change: change.change,
          })),
        );
        replayReport = {
          synthetic: replay.synthetic,
          source: replay.source,
          sessionsReplayed: replay.sessions.length,
          changes,
        };
      }
    }
    const passed = !blockedByValidation && boundedCheck?.withinCeiling === true && boundedCheck.hasProperty;
    const pipeline = CustomPolicyPipelineSchema.parse({
      pipelineId,
      tenantId,
      sentence: request.sentence,
      tools: request.tools,
      ruleClass: drafted.ruleClass,
      draftedPolicy: { language: 'cedar', text: drafted.text, reading: drafted.reading },
      draftedProperty: { text: property.text, reading: property.reading },
      validationFindings: findings,
      ...(boundedCheck === undefined ? {} : { boundedCheck }),
      ...(replayReport === undefined ? {} : { replayReport }),
      confirmations: [],
      state: passed ? 'awaiting_confirmation' : 'blocked',
      assurance: 'analysed',
      createdBy: auth.userId,
      createdAt: started,
      updatedAt: now().toISOString(),
    });
    await this.#save(pipeline);
    await this.#deps.db.tenant(tenantId, (sql) =>
      recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'policy.custom.drafted',
        subject: pipelineId,
        details: {
          state: pipeline.state,
          modelId: policyResponse.modelId,
          propertyModelId: propertyResponse.modelId,
        },
        at: now(),
      }),
    );
    return { pipeline, modelId: policyResponse.modelId };
  }

  /**
   * The person confirms both readings. Only then is the policy created, and it starts in log-only on test: it
   * reports what it would deny without denying anything until someone moves it to enforce.
   */
  async confirm(
    auth: AuthContext,
    pipelineId: string,
    request: { policyReadingConfirmed: boolean; propertyReadingConfirmed: boolean },
    signal: AbortSignal,
  ): Promise<{ pipeline: CustomPolicyPipeline; policy?: PolicyRecord }> {
    const tenantId = auth.tenant.tenantId;
    const pipeline = await this.#load(tenantId, pipelineId);
    if (pipeline === undefined) throw notFound('The custom policy');
    if (pipeline.state !== 'awaiting_confirmation') {
      throw conflict(
        `The custom policy is ${pipeline.state}; only one awaiting confirmation can be confirmed.`,
      );
    }
    if (!request.policyReadingConfirmed || !request.propertyReadingConfirmed) {
      throw invalid("Both readings, the policy's and the property's, must be confirmed.");
    }
    const now = this.#deps.clock.now();
    const policy = await this.#deps.db.tenant(tenantId, (sql) =>
      ensurePolicy(
        sql,
        {
          tenantId,
          sourceId: pipelineId,
          title: pipeline.sentence.slice(0, 200),
          kind: 'custom',
          assurance: 'analysed',
          language: pipeline.draftedPolicy.language,
          text: pipeline.draftedPolicy.text,
          tools: pipeline.tools,
          reading: pipeline.draftedPolicy.reading,
          provenance: { source: 'tenant', sentence: pipeline.sentence },
          status: 'active',
        },
        now,
      ),
    );
    await this.#activate(auth, policy, 'test', 'LOG_ONLY', signal);
    const confirmed = CustomPolicyPipelineSchema.parse({
      ...pipeline,
      confirmations: [
        ...pipeline.confirmations,
        { userId: auth.userId, confirmedAt: now.toISOString(), phase: 'initial' },
      ],
      state: 'confirmed',
      policyId: policy.policyId,
      updatedAt: now.toISOString(),
    });
    await this.#save(confirmed);
    const [record] = await this.#deps.db.tenant(tenantId, (sql) =>
      loadPolicies(sql, { policyId: policy.policyId }),
    );
    return { pipeline: confirmed, ...(record === undefined ? {} : { policy: record }) };
  }

  /**
   * Moves a custom policy through its soak: log-only on test, enforce on test, then log-only and enforce on prod.
   * A step is refused if the one before it is missing. Pack policies are not activated here: variants follow the
   * tenant's selection and the baseline and permits are part of the environment.
   */
  async setActivation(
    auth: AuthContext,
    policyId: string,
    request: { environment: Environment; mode: EnforcementMode },
    signal: AbortSignal,
  ): Promise<PolicyRecord> {
    const tenantId = auth.tenant.tenantId;
    const [policy] = await this.#deps.db.tenant(tenantId, (sql) => loadPolicies(sql, { policyId }));
    if (policy === undefined) throw notFound('The policy');
    if (policy.kind !== 'custom') throw conflict('Only custom policies are activated one by one.');
    const on = (environment: Environment) =>
      policy.activations.find((activation) => activation.environment === environment);
    if (request.mode === 'ENFORCE' && on(request.environment) === undefined) {
      throw conflict('A policy enforces only after a log-only soak in the same environment.');
    }
    if (request.environment === 'prod' && on('test')?.mode !== 'ENFORCE') {
      throw conflict('A policy reaches prod only after it enforces on test.');
    }
    await this.#activate(auth, policy, request.environment, request.mode, signal);
    if (request.mode === 'ENFORCE') {
      const pipelineRow = await this.#deps.db.tenant(tenantId, (sql) =>
        sql.maybe(
          z.object({ record: CustomPolicyPipelineSchema }),
          "SELECT record FROM custom_policy_pipelines WHERE record->>'policyId' = $1",
          [policyId],
        ),
      );
      if (pipelineRow !== undefined) {
        const at = this.#deps.clock.now().toISOString();
        await this.#save(
          CustomPolicyPipelineSchema.parse({
            ...pipelineRow.record,
            confirmations: [
              ...pipelineRow.record.confirmations,
              { userId: auth.userId, confirmedAt: at, phase: 'after_soak' },
            ],
            updatedAt: at,
          }),
        );
      }
    }
    const [updated] = await this.#deps.db.tenant(tenantId, (sql) => loadPolicies(sql, { policyId }));
    if (updated === undefined) throw notFound('The policy');
    return updated;
  }

  async #activate(
    auth: AuthContext,
    policy: PolicyRecord,
    environment: Environment,
    mode: EnforcementMode,
    signal: AbortSignal,
  ): Promise<void> {
    const tenantId = auth.tenant.tenantId;
    const gatewayArn = await this.#deps.ports.policyAdmin.gatewayArn({ tenantId, environment, signal });
    const { enginePolicyId } = await this.#deps.ports.policyAdmin.putPolicy({
      tenantId,
      environment,
      name: policy.policyId,
      description: policy.title,
      language: policy.language,
      text: renderTemplate(policy.text, { gatewayArn }),
      mode,
      signal,
    });
    await this.#deps.db.tenant(tenantId, async (sql) => {
      await upsertActivation(sql, {
        tenantId,
        policyId: policy.policyId,
        environment,
        mode,
        enginePolicyId,
        actor: auth.userId,
      });
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: 'policy.activation.set',
        subject: policy.policyId,
        details: { environment, mode },
        at: this.#deps.clock.now(),
      });
    });
  }
}
