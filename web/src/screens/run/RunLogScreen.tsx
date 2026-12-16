import type { ParkReason, PolicyRecord, RunStatus } from '@bosun/contracts';
import { type FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { useRunEvents } from '../../api/runEvents.ts';
import { usePersonName } from '../../app/people.ts';
import { useHandlesOperatorRequests } from '../../app/roles.ts';
import { useServices } from '../../app/services.ts';
import { Button, buttonClass } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { Field } from '../../ui/Field.tsx';
import { formatCost, formatDateTime } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp, type StampKind } from '../../ui/Stamp.tsx';
import { EmptyState, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { PolicyDrawer } from '../govern/PolicyCard.tsx';
import { buildLog, openWaits, waitingFor } from './logModel.ts';
import { RunLog } from './RunLog.tsx';
import './Run.css';

export const STATUS_STAMP: Record<RunStatus, { kind: StampKind; word: string }> = {
  queued: { kind: 'neutral', word: 'Queued' },
  running: { kind: 'neutral', word: 'Running' },
  // What a parked run waits for is not in its status; `runStamp` names it when the caller knows.
  parked: { kind: 'waiting', word: 'Waiting' },
  completed: { kind: 'allowed', word: 'Completed' },
  failed: { kind: 'blocked', word: 'Failed' },
  cancelled: { kind: 'blocked', word: 'Cancelled' },
};

/** What a parked run waits for, in words: an approver, an operator, or a service that is down. */
const PARKED_FOR: Record<ParkReason, string> = {
  approval: 'Waiting for approval',
  operator: 'Waiting for an operator',
  model_unavailable: 'Waiting for the model',
  context_unavailable: 'Waiting for the context graph',
};

/** A run's status as a stamp, naming what a parked run waits for when that is known. */
export function runStamp(status: RunStatus, parkedFor?: ParkReason): { kind: StampKind; word: string } {
  return status === 'parked' && parkedFor !== undefined
    ? { kind: 'waiting', word: PARKED_FOR[parkedFor] }
    : STATUS_STAMP[status];
}

const FINAL: readonly RunStatus[] = ['completed', 'failed', 'cancelled'];

/** How far below the window the end of the log may be while the reader still counts as following it. */
const FOLLOW_SLACK_PX = 240;

function CancelDrawer({ runId, onClose }: { runId: string; onClose: () => void }) {
  const [reason, setReason] = useState('');
  const cancel = useMutation('cancelRun', ['getRun', 'listRuns']);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if ((await cancel.run({ params: { runId }, body: { reason: reason.trim() } })) !== undefined) {
      onClose();
    }
  };
  return (
    <Drawer
      open
      title="Cancel this run"
      onClose={onClose}
      footer={
        <Button variant="danger" type="submit" form="cancel-form" busy={cancel.pending}>
          Cancel the run
        </Button>
      }
    >
      <form id="cancel-form" className="stack" onSubmit={(event) => void submit(event)}>
        <p className="soft">Writes that were already made are undone, step by step, and shown in the log.</p>
        <Field
          label="Why?"
          hint="Kept in the audit trail."
          value={reason}
          maxLength={500}
          required
          onChange={(event) => setReason(event.target.value)}
        />
        {cancel.error === undefined ? null : (
          <ErrorNote what="The run could not be cancelled." error={cancel.error} />
        )}
      </form>
    </Drawer>
  );
}

export function RunLogScreen() {
  const { runId } = useParams();
  const { environment, cache } = useServices();
  const live = useRunEvents(runId);
  const personName = usePersonName(
    live.events.flatMap((event) =>
      event.type === 'approval.decided'
        ? [event.decidedBy]
        : event.type === 'run.cancelled'
          ? [event.cancelledBy]
          : event.type === 'run.started'
            ? [event.initiator]
            : [],
    ),
  );
  const run = useRoute('getRun', runId === undefined ? null : { params: { runId } });
  const decisions = useRoute(
    'listDecisions',
    runId === undefined ? null : { query: { environment, runId, limit: 200 } },
  );
  const policies = useRoute('listPolicies', {});
  const variants = useRoute('listPolicyVariants', {});
  const [shown, setShown] = useState<PolicyRecord>();
  const [cancelling, setCancelling] = useState(false);

  // Each new event may have changed the run's status, added a decision record or opened an approval.
  const lastSeq = live.events[live.events.length - 1]?.seq;
  // biome-ignore lint/correctness/useExhaustiveDependencies: `lastSeq` is the trigger; the cache is stable.
  useEffect(() => {
    if (lastSeq !== undefined) {
      cache.invalidate(['getRun', 'listDecisions', 'listApprovals', 'listRuns', 'listOperatorRequests']);
    }
  }, [lastSeq]);

  const items = useMemo(
    () =>
      buildLog(live.events, {
        decisions: decisions.data?.decisions ?? [],
        policies: policies.data?.policies ?? [],
        variants: variants.data?.variants ?? [],
        personName,
      }),
    [live.events, decisions.data, policies.data, variants.data, personName],
  );

  // While the run is live and the reader is at the end of the log, the end stays in view as entries arrive.
  // A reader who scrolled up to read is left where they are.
  const end = useRef<HTMLDivElement>(null);
  const atEnd = useRef(true);
  useEffect(() => {
    const onScroll = () => {
      const edge = end.current?.getBoundingClientRect().top;
      atEnd.current = edge !== undefined && edge < window.innerHeight + FOLLOW_SLACK_PX;
    };
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => window.removeEventListener('scroll', onScroll);
  }, []);
  const itemCount = items.length;
  const following = !live.complete;
  useEffect(() => {
    if (itemCount > 0 && following && atEnd.current) {
      const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      end.current?.scrollIntoView({ block: 'end', behavior: calm ? 'auto' : 'smooth' });
    }
  }, [itemCount, following]);

  const summary = run.data?.run;
  const status = summary?.status;
  const waiting = items.findLast((item) => item.type === 'approval' && item.state === 'waiting');
  // Elements of a `foreach` can wait at the same time: the run waits until the last of their waits has ended.
  const waits = useMemo(() => openWaits(live.events), [live.events]);
  const stamp = status === undefined ? undefined : runStamp(status, waitingFor(waits));
  // A run with a wait for an operator links to its open request, for the people who answer it.
  const parkedForOperator = waits.some((wait) => wait.reason === 'operator');
  const handlesOperator = useHandlesOperatorRequests();
  const operatorRequests = useRoute(
    'listOperatorRequests',
    parkedForOperator && handlesOperator === true && runId !== undefined
      ? { query: { state: 'open', runId } }
      : null,
  );
  const operatorRequest = operatorRequests.data?.requests[0];
  const isFinal = status !== undefined && FINAL.includes(status);

  return (
    <Page
      title="Run log"
      lead={
        summary === undefined
          ? 'Every step, model call, tool call, decision and approval, as it happens.'
          : `${summary.workflow} in ${summary.environment}, started ${formatDateTime(summary.startedAt)}.`
      }
    >
      <div className="runlog">
        <div className="stack">
          {run.status === 'error' ? (
            <ErrorNote what="The run could not be loaded." error={run.error} onRetry={run.refetch} />
          ) : !live.loaded ? (
            live.error === undefined ? (
              <Skeleton lines={6} />
            ) : (
              <ErrorNote what="The run's events could not be loaded." error={live.error} />
            )
          ) : items.length === 0 ? (
            <EmptyState title="Nothing has happened yet">
              The run is queued. Its first step appears here as soon as it starts.
            </EmptyState>
          ) : (
            <RunLog items={items} onShowPolicy={setShown} />
          )}
          <div className="runlog__end" ref={end} />
          {live.loaded && live.error !== undefined ? (
            <p className="note note--warn">
              The log lost its connection and is trying again. What is shown is still correct.
            </p>
          ) : null}
        </div>

        <aside className="runlog__side" aria-label="Run summary">
          <Card
            level={2}
            title={isFinal ? 'Result' : 'Now'}
            aside={stamp === undefined ? undefined : <Stamp kind={stamp.kind} label={stamp.word} />}
          >
            <dl className="facts">
              <div>
                <dt>{isFinal ? 'Cost' : 'Cost so far'}</dt>
                <dd>{formatCost(summary?.costMicroUsd)}</dd>
              </div>
              <div>
                <dt>{isFinal ? 'Steps' : 'Steps started'}</dt>
                <dd>{run.data?.steps.length ?? '…'}</dd>
              </div>
              <div>
                <dt>Updates</dt>
                <dd>
                  {live.complete
                    ? 'Complete'
                    : live.mode === 'stream'
                      ? 'Live'
                      : live.mode === 'poll'
                        ? 'Live, checked every 1.5 s'
                        : 'Connecting'}
                </dd>
              </div>
            </dl>
            {runId !== undefined && isFinal ? (
              <Link to={`/learn/${runId}`} className={buttonClass('primary')}>
                See what it did and cost
              </Link>
            ) : null}
            {waiting?.type === 'approval' ? (
              <Link to={`/approvals/${waiting.approvalId}`} className={buttonClass('primary')}>
                Review and decide
              </Link>
            ) : null}
            {operatorRequest === undefined ? null : (
              <Link to={`/run/operator/${operatorRequest.requestId}`} className={buttonClass('primary')}>
                Review and decide
              </Link>
            )}
            {runId !== undefined && status !== undefined && !isFinal ? (
              <div>
                <button type="button" className="btn btn--link" onClick={() => setCancelling(true)}>
                  Cancel the run
                </button>
              </div>
            ) : null}
          </Card>
        </aside>
      </div>

      <PolicyDrawer
        policy={shown}
        variants={variants.data?.variants ?? []}
        onClose={() => setShown(undefined)}
      />
      {cancelling && runId !== undefined ? (
        <CancelDrawer runId={runId} onClose={() => setCancelling(false)} />
      ) : null}
    </Page>
  );
}
