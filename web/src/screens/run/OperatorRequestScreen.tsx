import type { AnyRouteResponse, OperatorRequestSummary } from '@bosun/contracts';
import { type FormEvent, useId, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { useHandlesOperatorRequests } from '../../app/roles.ts';
import { Button, buttonClass } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { TextArea } from '../../ui/Field.tsx';
import { formatDateTime, shortHash, toolLabel } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';
import {
  BEFORE_YOU_DECIDE,
  CHOICE_WORDS,
  LEDGER_WORDS,
  OPERATOR_CHOICES,
  type OperatorChoice,
  PARK_WORDS,
  REQUEST_STAMP,
} from './operatorWords.ts';
import { runStamp } from './RunLogScreen.tsx';
// The same two columns as the approval screen: the case on the left, the decision on the right.
import '../approvals/Approvals.css';

type Detail = AnyRouteResponse<'getOperatorRequest'>;

const RECORDED: Record<OperatorChoice, string> = {
  retry: 'Recorded. The run sends the call again.',
  continue: 'Recorded. The run goes on with the next step.',
  abandon: 'Recorded. The run stops and undoes what it can.',
};

export interface OperatorDecisionProps {
  detail: Detail;
  /** For a replaced request: the open request that took its place, when it is known. */
  replacement?: OperatorRequestSummary | undefined;
}

/** Retry, continue or abandon: three equal options, none chosen for the person, and a reason always required. */
function DecisionForm({ detail }: { detail: Detail }) {
  const notify = useToast();
  const { request } = detail;
  const name = useId();
  const choiceErrorId = useId();
  const [choice, setChoice] = useState<OperatorChoice>();
  const [reason, setReason] = useState('');
  const [choiceError, setChoiceError] = useState<string>();
  const [reasonError, setReasonError] = useState<string>();
  const decide = useMutation('decideOperatorRequest', [
    'getOperatorRequest',
    'listOperatorRequests',
    'getRun',
    'listRuns',
  ]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const written = reason.trim();
    setChoiceError(choice === undefined ? 'Choose what happens to the run.' : undefined);
    setReasonError(
      written === '' ? 'Say why. The reason is kept in the audit trail with your decision.' : undefined,
    );
    if (choice === undefined || written === '') {
      return;
    }
    const done = await decide.run({
      params: { requestId: request.requestId },
      body: { decision: choice, reason: written },
    });
    if (done !== undefined) {
      notify(RECORDED[choice], 'plain');
    }
  };

  return (
    <form className="stack" aria-label="Your decision" onSubmit={(event) => void submit(event)} noValidate>
      <fieldset className="fieldset" aria-describedby={choiceError === undefined ? undefined : choiceErrorId}>
        <legend className="field__label">What happens next</legend>
        <div className="choice">
          {OPERATOR_CHOICES.map((candidate) => (
            <label key={candidate} className="choice__option">
              <input
                type="radio"
                name={name}
                value={candidate}
                checked={choice === candidate}
                onChange={() => setChoice(candidate)}
              />
              <span className="choice__text">
                <strong>{CHOICE_WORDS[candidate].name}</strong>
                <span className="small soft">{CHOICE_WORDS[candidate].effect[request.reason]}</span>
              </span>
            </label>
          ))}
        </div>
        {choiceError === undefined ? null : (
          <p className="field__error" id={choiceErrorId} role="alert">
            {choiceError}
          </p>
        )}
      </fieldset>
      <TextArea
        label="Your reason"
        hint="Needed for every choice. It is kept in the audit trail and shown with the decision."
        value={reason}
        maxLength={1000}
        required
        error={reasonError}
        onChange={(event) => setReason(event.target.value)}
      />
      {decide.error === undefined ? null : (
        <ErrorNote what="Your decision was not recorded." error={decide.error} />
      )}
      <div>
        <Button variant="primary" type="submit" busy={decide.pending}>
          Record the decision
        </Button>
      </div>
    </form>
  );
}

/**
 * The one screen an operator needs for a parked run: what the run tried, why it waits, what each choice does,
 * and the decision. A decided or replaced request shows what happened instead, and offers no choice.
 */
export function OperatorDecision({ detail, replacement }: OperatorDecisionProps) {
  const { request, decision, runStatus, canDecide, cannotDecideReason } = detail;
  const personName = usePersonName([decision?.decidedBy]);
  const runLog = `/run/${request.runId}`;
  // An open request is what the parked run waits for.
  const status = runStamp(runStatus, request.state === 'open' ? 'operator' : undefined);

  return (
    <div className="approval">
      <div className="approval__case">
        <section className="section" aria-labelledby="tried-title">
          <h2 className="section-title" id="tried-title">
            What the run tried
          </h2>
          <p>
            In step <strong>{request.stepId}</strong>
            {request.itemKey === undefined ? null : (
              <>
                {' '}
                for <strong>{request.itemKey}</strong>
              </>
            )}
            {request.tool === undefined ? (
              <>, the run reached a call that needs a person.</>
            ) : (
              <>
                , the run called <strong>{toolLabel(request.tool)}</strong>.
              </>
            )}
          </p>
          <dl className="facts">
            <div>
              <dt>The run</dt>
              <dd>
                <Stamp kind={status.kind} label={status.word} />
              </dd>
            </div>
            <div>
              <dt>Environment</dt>
              <dd>{request.environment}</dd>
            </div>
            <div>
              <dt>Asked</dt>
              <dd>{formatDateTime(request.requestedAt)}</dd>
            </div>
          </dl>
          <p className="small soft">
            Run{' '}
            <Link to={runLog} className="mono">
              {request.runId}
            </Link>
            . The request carries references and hashes, never the call’s values; the run log shows the step.
          </p>
        </section>

        <section className="section" aria-labelledby="why-title">
          <h2 className="section-title" id="why-title">
            {request.state === 'open' ? 'Why it is parked' : 'Why it was parked'}
          </h2>
          <p>{PARK_WORDS[request.reason].why}</p>
          {request.ledgerState === undefined && request.idempotencyKey === undefined ? null : (
            <dl className="facts">
              {request.ledgerState === undefined ? null : (
                <div>
                  <dt>Ledger entry</dt>
                  <dd>{LEDGER_WORDS[request.ledgerState]}</dd>
                </div>
              )}
              {request.idempotencyKey === undefined ? null : (
                <div>
                  <dt>Sent with the key</dt>
                  <dd className="mono">{request.idempotencyKey}</dd>
                </div>
              )}
            </dl>
          )}
          {request.actionHash === undefined ? null : (
            <p className="small soft">
              The call is identified by its action hash (
              <span className="mono" title={request.actionHash}>
                {shortHash(request.actionHash)}
              </span>
              ).
            </p>
          )}
        </section>

        {request.state === 'open' && canDecide ? (
          <section className="section" aria-labelledby="before-title">
            <h2 className="section-title" id="before-title">
              Before you decide
            </h2>
            <p>{BEFORE_YOU_DECIDE[request.reason]}</p>
            <p className="small soft">
              Your decision lets nothing past a policy: a retry is checked by the gateway again, like any
              call.
            </p>
          </section>
        ) : null}
      </div>

      <aside className="approval__decide" aria-label="Decision">
        {decision !== undefined ? (
          <Card
            level={2}
            title={`Decided: ${CHOICE_WORDS[decision.decision].name}`}
            aside={<Stamp kind="neutral" label={CHOICE_WORDS[decision.decision].done} />}
          >
            <p>“{decision.reason}”</p>
            <p className="small soft">
              By {personName(decision.decidedBy)} on {formatDateTime(decision.decidedAt)}.{' '}
              {CHOICE_WORDS[decision.decision].effect[request.reason]}
            </p>
            <div>
              <Link to={runLog} className={buttonClass('primary')}>
                Back to the run log
              </Link>
            </div>
          </Card>
        ) : request.state === 'superseded' ? (
          <Card
            level={2}
            tone="warn"
            title="Replaced by a later request"
            aside={<Stamp kind={REQUEST_STAMP.superseded.kind} label={REQUEST_STAMP.superseded.word} />}
          >
            <p>
              {cannotDecideReason ??
                'A later request for the same step replaced this one; decide that one instead.'}
            </p>
            <p className="small soft">
              The task asked again with a new token, so only the later request can resume the run.
            </p>
            {replacement === undefined ? (
              <p className="small">
                <Link to={runLog}>Open the run log</Link>
              </p>
            ) : (
              <div>
                <Link to={`/run/operator/${replacement.requestId}`} className={buttonClass('primary')}>
                  Go to the current request
                </Link>
              </div>
            )}
          </Card>
        ) : canDecide ? (
          <Card
            level={2}
            title="Your decision"
            aside={<Stamp kind={REQUEST_STAMP.open.kind} label={REQUEST_STAMP.open.word} />}
          >
            <DecisionForm detail={detail} />
            <p className="small">
              <Link to={runLog}>Open the run log</Link>
            </p>
          </Card>
        ) : (
          <Card
            level={2}
            tone="warn"
            title="Nothing to resume"
            aside={<Stamp kind={status.kind} label={status.word} />}
          >
            <p>{cannotDecideReason ?? 'This request cannot be decided now.'}</p>
            <p className="small">
              <Link to={runLog}>Open the run log</Link>
            </p>
          </Card>
        )}
      </aside>
    </div>
  );
}

export function OperatorRequestScreen() {
  const { requestId } = useParams();
  const handles = useHandlesOperatorRequests();
  const detail = useRoute(
    'getOperatorRequest',
    handles === true && requestId !== undefined ? { params: { requestId } } : null,
  );
  const request = detail.data?.request;
  // A replaced request points to the open one for the same step, when there is one.
  const open = useRoute(
    'listOperatorRequests',
    request?.state === 'superseded' ? { query: { state: 'open' } } : null,
  );
  const replacement = open.data?.requests.find(
    (candidate) =>
      candidate.runId === request?.runId &&
      candidate.stepId === request.stepId &&
      candidate.itemKey === request.itemKey,
  );

  return (
    <Page
      title={
        request === undefined
          ? 'Operator request'
          : `${PARK_WORDS[request.reason].short}: ${request.tool === undefined ? request.stepId : toolLabel(request.tool)}`
      }
      lead="A run waits for one decision about one call: retry it, continue past it, or abandon the run. Your reason is kept in the audit trail."
    >
      {handles === false ? (
        <p className="note note--warn">
          <strong>Operator requests are for operators and owners.</strong> Your role includes neither, so this
          request is not shown. Ask the workspace owner if you should handle parked runs.
        </p>
      ) : (
        <Async query={detail} what="The operator request" skeleton={<Skeleton lines={8} />}>
          {(data) => <OperatorDecision detail={data} replacement={replacement} />}
        </Async>
      )}
    </Page>
  );
}
