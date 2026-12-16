import {
  type AnyRouteResponse,
  DEFAULT_PORT,
  type ImprovementProposal,
  type RunTrace,
} from '@bosun/contracts';
import { useNavigate, useParams } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { Select } from '../../ui/Field.tsx';
import { formatCost, formatDateTime, formatDurationMs, NOT_MEASURED, shortHash } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { Table } from '../../ui/Table.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { STATUS_STAMP } from '../run/RunLogScreen.tsx';

type Cost = AnyRouteResponse<'getRunCost'>;
type TraceStep = RunTrace['steps'][number];

const KIND_WORDS = {
  agent: 'Agent',
  tool: 'Deterministic call',
  rule: 'Deterministic rule',
  approval: 'Person',
} as const;

const STEP_STATUS: Record<TraceStep['step']['status'], string> = {
  running: 'Running',
  waiting: 'Waiting on a person',
  completed: 'Completed',
  failed: 'Failed',
  denied: 'Blocked by policy',
  compensated: 'Undone',
};

const elapsed = (from: string, to: string | undefined) =>
  to === undefined ? undefined : new Date(to).getTime() - new Date(from).getTime();

/** Time the step spent waiting for models and tools, as the events measured it. */
function measuredLatency(step: TraceStep): number | undefined {
  const timed = step.events.flatMap((event) =>
    event.type === 'model.called' || event.type === 'tool.called' || event.type === 'context.queried'
      ? [event.latencyMs]
      : [],
  );
  return timed.length === 0 ? undefined : timed.reduce((sum, value) => sum + value, 0);
}

function decisionsOf(step: TraceStep): string {
  const calls = step.events.filter((event) => event.type === 'tool.called');
  if (calls.length === 0) {
    return 'No tool call';
  }
  const blocked = calls.filter((call) => call.decision === 'denied').length;
  return blocked === 0 ? `${calls.length} allowed` : `${calls.length - blocked} allowed, ${blocked} blocked`;
}

/** Step costs are fractions of a cent: four decimals for every row. */
const STEP_COST_DIGITS = 4;

function Trace({ trace, cost }: { trace: RunTrace; cost: Cost | undefined }) {
  const costOf = new Map(cost?.steps.map((step) => [step.stepId, step]));
  const contextRefs = trace.steps.flatMap((step) =>
    step.events.filter((event) => event.type === 'context.queried'),
  );
  return (
    <section className="section" aria-labelledby="trace-title">
      <h2 className="section-title" id="trace-title">
        Trace of {trace.run.workflow}
      </h2>
      <dl className="facts">
        <div>
          <dt>Started</dt>
          <dd>{formatDateTime(trace.run.startedAt)}</dd>
        </div>
        <div>
          <dt>Took</dt>
          <dd>{formatDurationMs(elapsed(trace.run.startedAt, trace.run.endedAt))}</dd>
        </div>
        <div>
          <dt>Cost</dt>
          <dd>{formatCost(cost?.totalMicroUsd ?? trace.run.costMicroUsd)}</dd>
        </div>
        <div>
          <dt>Outcome</dt>
          <dd>{STATUS_STAMP[trace.run.status].word}</dd>
        </div>
      </dl>
      <Table
        caption="Each step of the run, with cost and latency"
        rows={trace.steps}
        rowKey={(row) => `${row.step.stepId}-${row.step.itemKey ?? ''}-${row.step.attempt}`}
        columns={[
          {
            header: 'Step',
            cell: (row) => (
              <>
                <strong>{row.step.stepId}</strong>
                {row.step.itemKey === undefined ? null : <span className="soft"> · {row.step.itemKey}</span>}
                <br />
                <span className="soft">{KIND_WORDS[row.step.kind]}</span>
              </>
            ),
          },
          {
            header: 'Result',
            // The default port is where every step without ports of its own leaves: naming it says nothing.
            cell: (row) =>
              row.step.port === undefined || row.step.port === DEFAULT_PORT
                ? STEP_STATUS[row.step.status]
                : `${STEP_STATUS[row.step.status]} (${row.step.port})`,
          },
          { header: 'Decisions', cell: decisionsOf },
          {
            header: 'Tokens in / out',
            numeric: true,
            cell: (row) => {
              const measured = costOf.get(row.step.stepId);
              return measured === undefined || measured.modelCalls === 0
                ? 'No model'
                : `${measured.inputTokens} / ${measured.outputTokens}`;
            },
          },
          {
            header: 'Model and tool time',
            numeric: true,
            cell: (row) => formatDurationMs(measuredLatency(row)),
          },
          {
            header: 'Step time',
            numeric: true,
            cell: (row) => formatDurationMs(elapsed(row.step.startedAt, row.step.endedAt)),
          },
          {
            header: 'Cost',
            numeric: true,
            // One precision down the column; a step that called no model says so instead of a zero.
            cell: (row) => {
              const measured = costOf.get(row.step.stepId);
              return measured !== undefined && measured.modelCalls === 0 && !row.step.costMicroUsd
                ? 'No model'
                : formatCost(row.step.costMicroUsd, STEP_COST_DIGITS);
            },
          },
        ]}
      />
      {contextRefs.length === 0 ? null : (
        <div className="stack-tight">
          <h3 className="caption">What the run asked the context graph</h3>
          <ul className="plain-list">
            {contextRefs.map((event) => (
              <li key={event.seq} className="quote">
                “{event.ref.query}”
                <cite>
                  {event.ref.ontologyVersion} · as {event.ref.persona} · sources as of{' '}
                  {formatDateTime(event.ref.asOf)}
                </cite>
              </li>
            ))}
          </ul>
        </div>
      )}
    </section>
  );
}

function Audit({ runId }: { runId: string }) {
  const audit = useRoute('verifyRunAudit', { params: { runId } });
  return (
    <section className="section" aria-labelledby="audit-title">
      <h2 className="section-title" id="audit-title">
        Audit trail
      </h2>
      <Async query={audit} what="The audit check" skeleton={<Skeleton lines={3} />}>
        {(result) => (
          <Card
            level={3}
            tone={result.verified ? 'allow' : 'deny'}
            title={result.verified ? 'The record is intact' : 'The record does not match'}
            aside={
              <Stamp
                kind={result.verified ? 'verified' : 'blocked'}
                label={result.verified ? 'Chain verified' : 'Chain broken'}
              />
            }
          >
            <p>
              {result.verified
                ? `Each of the ${result.recordCount} records links to the one before it, and the last one matches the hash the registry stored when the run ended.`
                : `Record ${result.brokenAt === undefined ? NOT_MEASURED : result.brokenAt + 1} of ${result.recordCount} does not link to the one before it, or the last hash differs from the registry's.`}
            </p>
            <dl className="facts">
              <div>
                <dt>Chain hash</dt>
                <dd className="mono" title={result.chainHash}>
                  {result.chainHash === undefined ? NOT_MEASURED : shortHash(result.chainHash)}
                </dd>
              </div>
              <div>
                <dt>Registry hash</dt>
                <dd className="mono" title={result.registryHash}>
                  {result.registryHash === undefined ? NOT_MEASURED : shortHash(result.registryHash)}
                </dd>
              </div>
              <div>
                <dt>Cannot be changed until</dt>
                <dd>{formatDateTime(result.retainUntil)}</dd>
              </div>
              <div>
                <dt>Checked</dt>
                <dd>{formatDateTime(result.verifiedAt)}</dd>
              </div>
            </dl>
            <div>
              <Button onClick={audit.refetch}>Check again</Button>
            </div>
          </Card>
        )}
      </Async>
    </section>
  );
}

const PROPOSAL_KIND = { policy: 'Policy', context: 'Context', instruction: 'Agent instructions' } as const;

function Proposal({ proposal }: { proposal: ImprovementProposal }) {
  const notify = useToast();
  const decide = useMutation('decideImprovement', ['listImprovements']);
  const send = async (verdict: 'accept' | 'reject') => {
    const done = await decide.run({ params: { proposalId: proposal.proposalId }, body: { verdict } });
    if (done !== undefined) {
      notify(
        verdict === 'accept' ? 'Accepted. Nothing changes until it passes its own checks.' : 'Rejected.',
      );
    }
  };
  return (
    <Card
      level={3}
      title={proposal.title}
      actions={
        proposal.status === 'proposed' ? (
          <>
            <Button busy={decide.pending} onClick={() => void send('accept')}>
              Accept
            </Button>
            <Button disabled={decide.pending} onClick={() => void send('reject')}>
              Reject
            </Button>
          </>
        ) : undefined
      }
      aside={
        proposal.status === 'proposed' ? (
          <Stamp kind="waiting" label="Proposed" />
        ) : (
          <Stamp
            kind={proposal.status === 'accepted' ? 'allowed' : 'blocked'}
            label={proposal.status === 'accepted' ? 'Accepted' : 'Rejected'}
          />
        )
      }
    >
      <p className="caption">{PROPOSAL_KIND[proposal.kind]}</p>
      <p>{proposal.summary}</p>
      <p className="small soft">
        Drawn from {proposal.evidenceRuns.length} {proposal.evidenceRuns.length === 1 ? 'run' : 'runs'} ·{' '}
        {formatDateTime(proposal.createdAt)}
      </p>
      {decide.error === undefined ? null : (
        <ErrorNote what="Your decision was not recorded." error={decide.error} />
      )}
    </Card>
  );
}

function RunReview({ runId }: { runId: string }) {
  const trace = useRoute('getRunTrace', { params: { runId } });
  const cost = useRoute('getRunCost', { params: { runId } });
  return (
    <>
      <Async query={trace} what="The trace" skeleton={<Skeleton block />}>
        {(data) => <Trace trace={data} cost={cost.data} />}
      </Async>
      <Audit runId={runId} />
    </>
  );
}

export function LearnScreen() {
  const params = useParams();
  const navigate = useNavigate();
  const { environment } = useServices();
  const runs = useRoute('listRuns', { query: { environment, limit: 20 } });
  const improvements = useRoute('listImprovements', {});
  const list = runs.data?.runs ?? [];
  const runId = params.runId ?? list.find((run) => run.endedAt !== undefined)?.runId ?? list[0]?.runId;

  return (
    <Page
      title="Learn"
      lead="What a run did, what it cost, proof that its record is intact, and what the platform suggests changing."
    >
      <Async query={runs} what="The runs" skeleton={<Skeleton block />}>
        {() =>
          runId === undefined ? (
            <EmptyState title="No run to learn from yet">
              Start a run on the Run stage. Its trace, cost and audit check appear here when it ends.
            </EmptyState>
          ) : (
            <>
              {list.length < 2 ? null : (
                <div className="reading">
                  <Select
                    label="Run"
                    value={runId}
                    onChange={(event) => void navigate(`/learn/${event.target.value}`)}
                  >
                    {list.map((run) => (
                      <option key={run.runId} value={run.runId}>
                        {run.workflow} · {formatDateTime(run.startedAt)} · {run.status}
                      </option>
                    ))}
                  </Select>
                </div>
              )}
              <RunReview key={runId} runId={runId} />
            </>
          )
        }
      </Async>

      <section className="section" aria-labelledby="improve-title">
        <h2 className="section-title" id="improve-title">
          Suggested improvements
        </h2>
        <Async query={improvements} what="The suggestions" skeleton={<Skeleton lines={3} />}>
          {(data) =>
            data.proposals.length === 0 ? (
              <EmptyState title="No suggestion yet">
                After a few runs the platform proposes changes to a policy, to the context or to an agent's
                instructions. A person accepts or rejects each one; nothing is applied by itself.
              </EmptyState>
            ) : (
              <div className="grid-cards">
                {data.proposals.map((proposal) => (
                  <Proposal key={proposal.proposalId} proposal={proposal} />
                ))}
              </div>
            )
          }
        </Async>
      </section>
    </Page>
  );
}
