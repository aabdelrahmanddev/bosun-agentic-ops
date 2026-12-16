import {
  type ImprovementProposal,
  ImprovementProposalSchema,
  JsonSchemaSchema,
  McpToolNameSchema,
  OntologyElementSchema,
  type RunEvent,
  type RunId,
} from '@bosun/contracts';
import { z } from 'zod';
import type { Deps } from '../../deps.ts';
import type { AuthContext } from '../../http/auth.ts';
import { recordAudit } from '../../lib/audit.ts';
import { newId } from '../../lib/ids.ts';
import { generateFor, parseModelOutput } from '../../lib/model-usage.ts';
import { conflict, notFound } from '../common.ts';
import type { CustomPolicyService } from '../policies/custom.ts';
import { FINAL_STATUSES, findRun, runEvents } from '../runs/repository.ts';

const ProposalOutputSchema = z.object({
  proposals: z
    .array(
      z.object({
        kind: z.enum(['policy', 'context', 'instruction']),
        title: z.string().min(1).max(200),
        summary: z.string().min(1).max(4000),
        sentence: z.string().min(1).max(1000).optional(),
        tools: z.array(z.string()).optional(),
      }),
    )
    .max(5),
});

const PROPOSAL_OUTPUT = JsonSchemaSchema.parse({
  type: 'object',
  additionalProperties: false,
  required: ['proposals'],
  properties: {
    proposals: {
      type: 'array',
      maxItems: 5,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['kind', 'title', 'summary'],
        properties: {
          kind: { enum: ['policy', 'context', 'instruction'] },
          title: { type: 'string' },
          summary: {
            type: 'string',
            description: 'What would change and what it would have changed in this run.',
          },
          sentence: {
            type: 'string',
            description: 'Policy proposals: the rule in one sentence a person can confirm.',
          },
          tools: {
            type: 'array',
            items: { type: 'string' },
            description: 'Policy proposals: the tools the rule is about.',
          },
        },
      },
    },
  },
});

const SYSTEM =
  'You review the trace of a finished workflow run and propose at most five improvements: a policy refinement ' +
  '(a rule in one sentence and the tools it concerns), a context learning (a fact the ontology should hold), or an ' +
  'instruction change for an agent. Base every proposal on what the trace shows; propose nothing when nothing ' +
  'stands out. A person reviews each proposal; nothing you propose is applied by itself.';

/** The trace as the model sees it: what happened, without payloads, which stay in the tenant's bucket. */
export function describeTrace(events: readonly RunEvent[]): string {
  return events
    .map((event) => {
      switch (event.type) {
        case 'tool.called':
          return `#${event.seq} ${event.stepId}: ${event.tool} on ${event.lane} lane ${event.decision}${
            event.reading === undefined ? '' : ` (${event.reading})`
          }, outcome ${event.outcome}`;
        case 'model.called':
          return `#${event.seq} ${event.stepId}: model ${event.modelRole} ${event.inputTokens}+${event.outputTokens} tokens`;
        case 'step.failed':
          return `#${event.seq} ${event.stepId}: failed ${event.error.code}: ${event.error.message}`;
        case 'approval.requested':
          return `#${event.seq} ${event.stepId}: approval requested from ${event.requiredRole}`;
        case 'approval.decided':
          return `#${event.seq} ${event.stepId}: approval ${event.verdict}`;
        case 'approval.expired': {
          // An escalating approval's first stage also ends this way, and the run then waits for the next
          // role: a reviewer told only "expired" would take an escalation for a request nobody answered.
          const request = event.escalatedTo === undefined ? 'ended' : `moved to ${event.escalatedTo}`;
          return `#${event.seq} ${event.stepId}: approval not decided in time; the request ${request}`;
        }
        case 'run.failed':
          return `#${event.seq} run failed: ${event.error.code}`;
        default:
          return `#${event.seq} ${event.type}`;
      }
    })
    .join('\n');
}

export class LearnService {
  readonly #deps: Deps;
  readonly #custom: CustomPolicyService;

  constructor(deps: Deps, custom: CustomPolicyService) {
    this.#deps = deps;
    this.#custom = custom;
  }

  async list(auth: AuthContext): Promise<ImprovementProposal[]> {
    const rows = await this.#deps.db.tenant(auth.tenant.tenantId, (sql) =>
      sql.many(
        z.object({ record: ImprovementProposalSchema }),
        'SELECT record FROM improvement_proposals ORDER BY created_at DESC LIMIT 200',
      ),
    );
    return rows.map((row) => row.record);
  }

  /** Proposes improvements from a finished run's trace, with a model call. Stored as proposals for a person. */
  async propose(
    auth: AuthContext,
    runId: RunId,
    signal: AbortSignal,
  ): Promise<{ proposals: ImprovementProposal[]; modelId: string }> {
    const tenantId = auth.tenant.tenantId;
    const events = await this.#deps.db.tenant(tenantId, async (sql) => {
      const run = await findRun(sql, runId);
      if (run === undefined) throw notFound('The run');
      if (!FINAL_STATUSES.includes(run.status))
        throw conflict('Improvements are proposed from finished runs only.');
      return runEvents(sql, runId);
    });
    const response = await generateFor(
      this.#deps.db,
      this.#deps.ports.model,
      tenantId,
      () => this.#deps.clock.now(),
      {
        role: 'agent',
        purpose: 'propose-improvements',
        system: SYSTEM,
        prompt: `Run ${runId}:\n${describeTrace(events)}`,
        output: {
          name: 'propose_improvements',
          description: 'The proposed improvements.',
          schema: PROPOSAL_OUTPUT,
        },
        maxTokens: 3000,
        signal,
      },
    );
    const output = parseModelOutput(ProposalOutputSchema, response);
    const now = this.#deps.clock.now();
    const proposals = output.proposals.map((proposal) => {
      const tools = (proposal.tools ?? []).filter((tool) => McpToolNameSchema.safeParse(tool).success);
      return ImprovementProposalSchema.parse({
        proposalId: newId('imp', now),
        kind: proposal.kind,
        title: proposal.title,
        summary: proposal.summary,
        evidenceRuns: [runId],
        status: 'proposed',
        ...(proposal.kind === 'policy' && proposal.sentence !== undefined && tools.length > 0
          ? { draft: { sentence: proposal.sentence, tools } }
          : {}),
        createdAt: now.toISOString(),
      });
    });
    await this.#deps.db.tenant(tenantId, async (sql) => {
      for (const proposal of proposals) {
        await sql.exec(
          `INSERT INTO improvement_proposals (tenant_id, proposal_id, status, record) VALUES ($1, $2, 'proposed', $3)`,
          [tenantId, proposal.proposalId, JSON.stringify(proposal)],
        );
      }
    });
    return { proposals, modelId: response.modelId };
  }

  /**
   * Accepting a proposal creates a draft, never a live change: a policy proposal starts a custom-policy pipeline
   * (which still needs its checks and a person's confirmation), a context proposal becomes a proposed ontology
   * element awaiting review. An instruction proposal is recorded for the author of the SOP.
   */
  async decide(
    auth: AuthContext,
    proposalId: string,
    request: { verdict: 'accept' | 'reject'; reason?: string | undefined },
    signal: AbortSignal,
  ): Promise<ImprovementProposal> {
    const tenantId = auth.tenant.tenantId;
    const row = await this.#deps.db.tenant(tenantId, (sql) =>
      sql.maybe(
        z.object({ record: ImprovementProposalSchema }),
        'SELECT record FROM improvement_proposals WHERE proposal_id = $1',
        [proposalId],
      ),
    );
    if (row === undefined) throw notFound('The proposal');
    const proposal = row.record;
    if (proposal.status !== 'proposed') throw conflict(`The proposal is already ${proposal.status}.`);
    let draftRef: string | undefined;
    if (request.verdict === 'accept') {
      const draft = proposal.draft;
      if (
        proposal.kind === 'policy' &&
        draft?.sentence !== undefined &&
        draft.tools !== undefined &&
        draft.tools.length > 0
      ) {
        const { pipeline } = await this.#custom.draft(
          auth,
          { sentence: draft.sentence, tools: draft.tools },
          signal,
        );
        draftRef = pipeline.pipelineId;
      } else if (proposal.kind === 'context' && draft?.element !== undefined) {
        const element = OntologyElementSchema.parse({
          ...draft.element,
          layer: 'extension',
          review: { state: 'proposed' },
        });
        await this.#deps.db.tenant(tenantId, (sql) =>
          sql.exec(
            `INSERT INTO ontology_elements (tenant_id, iri, layer, kind, element, review_state)
             VALUES ($1, $2, 'extension', $3, $4, 'proposed') ON CONFLICT (tenant_id, iri) DO NOTHING`,
            [tenantId, element.iri, element.kind, JSON.stringify(element)],
          ),
        );
        draftRef = element.iri;
      }
    }
    const decided = ImprovementProposalSchema.parse({
      ...proposal,
      status: request.verdict === 'accept' ? 'accepted' : 'rejected',
      ...(draftRef === undefined ? {} : { draftRef }),
    });
    await this.#deps.db.tenant(tenantId, async (sql) => {
      await sql.exec('UPDATE improvement_proposals SET status = $2, record = $3 WHERE proposal_id = $1', [
        proposalId,
        decided.status,
        JSON.stringify(decided),
      ]);
      await recordAudit(sql, {
        tenantId,
        actor: auth.userId,
        action: `improvement.${decided.status}`,
        subject: proposalId,
        details: {
          ...(draftRef === undefined ? {} : { draftRef }),
          ...(request.reason === undefined ? {} : { reason: request.reason }),
        },
        at: this.#deps.clock.now(),
      });
    });
    return decided;
  }
}
