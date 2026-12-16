import type { AnyRouteResponse, ToolDescriptor } from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { Link, useParams } from 'react-router';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { useServices } from '../../app/services.ts';
import { Button, buttonClass } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { TextArea } from '../../ui/Field.tsx';
import { fieldLabel, formatDateTime, formatMoney, roleLabel, shortHash, toolLabel } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { APPROVAL_STAMP } from './ApprovalsInbox.tsx';
import './Approvals.css';

type Detail = AnyRouteResponse<'getApproval'>;

const RISK: Record<ToolDescriptor['risk'], string> = {
  read: 'It reads and changes nothing.',
  low: 'A low-risk change that can be reversed.',
  write: 'It changes a record in the connected system.',
  monetary: 'It moves or commits money.',
  destructive: 'It cannot be undone.',
  external: 'It is visible outside your company and cannot be recalled.',
};

function show(value: unknown): string {
  return typeof value === 'string' ? value : JSON.stringify(value);
}

export interface ApprovalDecisionProps {
  detail: Detail;
  /** The approver's own limit in minor units, from their membership, when the request names one. */
  limitMinor: number | undefined;
  tool: ToolDescriptor | undefined;
}

/**
 * The records a request rests on, read for the person deciding when they open them. Nothing is fetched until
 * then: evidence can be large, and most decisions do not need it.
 */
function Evidence({ approvalId, refs }: { approvalId: string; refs: readonly string[] }) {
  const [opened, setOpened] = useState(false);
  const evidence = useRoute('getApprovalEvidence', opened ? { params: { approvalId } } : null);
  return (
    <details className="more" onToggle={(event) => setOpened(opened || event.currentTarget.open)}>
      <summary>
        {refs.length === 1
          ? '1 record this request rests on'
          : `${refs.length} records this request rests on`}
      </summary>
      {!opened ? null : (
        <Async query={evidence} what="The evidence" skeleton={<Skeleton lines={3} />}>
          {(data) =>
            data.evidence.length === 0 ? (
              <ul className="bullets small">
                {refs.map((ref) => (
                  <li key={ref} className="mono">
                    {ref}
                  </li>
                ))}
              </ul>
            ) : (
              <div className="stack">
                {data.evidence.map((item, index) => (
                  <div key={item.ref} className="stack-tight">
                    {/* An object key is case-sensitive: shown as it is, not in the caption's capitals. */}
                    <p className="small mono">{item.ref}</p>
                    <CodeBlock
                      label={`Record ${index + 1} of ${data.evidence.length}`}
                      code={item.contentType.includes('json') ? prettyJson(item.content) : item.content}
                    />
                    {item.truncated ? (
                      <p className="small soft">Cut at 64 KiB: the full record is in your bucket.</p>
                    ) : null}
                  </div>
                ))}
              </div>
            )
          }
        </Async>
      )}
    </details>
  );
}

function prettyJson(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/**
 * The one screen an approver needs: what will happen, why a person is asked, what is at stake, and two
 * buttons. Rejecting needs a reason in the approver's words; approving does not, and nothing is written for
 * the approver when they leave it empty.
 */
export function ApprovalDecision({ detail, limitMinor, tool }: ApprovalDecisionProps) {
  const notify = useToast();
  const { approval, decision } = detail;
  const personName = usePersonName([decision?.decidedBy]);
  const [reason, setReason] = useState('');
  const [reasonError, setReasonError] = useState<string>();
  const decide = useMutation('decideApproval', ['getApproval', 'listApprovals', 'getRun']);
  const open = approval.state === 'pending' || approval.state === 'escalated';
  const { action, amount } = approval;
  const overLimit = amount !== undefined && limitMinor !== undefined && amount.amountMinor > limitMinor;

  const send = async (verdict: 'approve' | 'reject') => {
    const written = reason.trim();
    if (verdict === 'reject' && written === '') {
      setReasonError(
        'Say why you reject it. The reason is kept in the audit trail and shown in the run log.',
      );
      return;
    }
    setReasonError(undefined);
    const done = await decide.run({
      params: { approvalId: approval.approvalId },
      body: written === '' ? { verdict } : { verdict, reason: written },
    });
    if (done !== undefined) {
      notify(
        verdict === 'approve' ? 'Approved. The run continues.' : 'Rejected. The run takes its failure path.',
        verdict === 'approve' ? 'allow' : 'deny',
      );
    }
  };

  // The values of the call as a person reads them: money as money, and without the platform's own key.
  const hidden = new Set([tool?.monetary?.currencyField, tool?.idempotency.keyArgument]);
  const amountField = tool?.monetary?.amountField;
  const values =
    action === undefined
      ? []
      : Object.entries(action.input).flatMap(([name, value]) =>
          hidden.has(name)
            ? []
            : [
                {
                  name,
                  label: fieldLabel(name === amountField ? 'amount' : name),
                  text: name === amountField && amount !== undefined ? formatMoney(amount) : show(value),
                },
              ],
        );

  return (
    <div className="approval">
      <div className="approval__case">
        <section className="section" aria-labelledby="what-title">
          <h2 className="section-title" id="what-title">
            {decision === undefined ? 'What will happen' : 'What was asked'}
          </h2>
          {action === undefined ? (
            <p>
              {open
                ? 'The workflow continues past its approval step '
                : 'The workflow asked to continue past its approval step '}
              <strong>{approval.stepId}</strong>. No system is called by this decision itself.
            </p>
          ) : (
            <>
              {/* Once decided, the request is history: what happened after it is in the run log. */}
              <p>
                {open ? 'The workflow will call ' : 'The workflow asked to call '}
                <strong>{toolLabel(action.tool)}</strong> once, with exactly these values:
              </p>
              <dl className="facts">
                {values.map((entry) => (
                  <div key={entry.name}>
                    <dt>{entry.label}</dt>
                    <dd>{entry.text}</dd>
                  </div>
                ))}
              </dl>
              <details className="more">
                <summary>The exact action as JSON</summary>
                <CodeBlock label="Action" code={JSON.stringify(action, null, 2)} />
              </details>
            </>
          )}
        </section>

        <section className="section" aria-labelledby="why-title">
          <h2 className="section-title" id="why-title">
            {decision === undefined ? 'Why you are asked' : 'Why a person was asked'}
          </h2>
          <p>{approval.reason}</p>
        </section>

        <section className="section" aria-labelledby="risk-title">
          <h2 className="section-title" id="risk-title">
            The risk
          </h2>
          <dl className="facts">
            {amount === undefined ? null : (
              <div>
                <dt>This action</dt>
                <dd className="statement">{formatMoney(amount)}</dd>
              </div>
            )}
            {amount === undefined || approval.limitAttr === undefined ? null : (
              <div>
                <dt>Your approval limit, per action</dt>
                <dd className="statement">
                  {limitMinor === undefined
                    ? 'Not set'
                    : formatMoney({ amountMinor: limitMinor, currency: amount.currency })}
                </dd>
              </div>
            )}
          </dl>
          {overLimit ? (
            <p className="note note--deny">
              The amount is above your approval limit. Your approval will be refused.
            </p>
          ) : null}
          {tool === undefined ? null : (
            <p>
              {RISK[tool.risk]}{' '}
              {tool.compensation === undefined
                ? ''
                : `If a later step fails, it is undone with ${toolLabel(tool.compensation)}.`}
            </p>
          )}
          <p className="small soft">
            Your decision is bound to this exact action (
            <span className="mono" title={approval.actionHash}>
              {shortHash(approval.actionHash)}
            </span>
            ). If anything in it changes, it needs a new approval.
          </p>
          {approval.evidenceRefs.length === 0 ? null : (
            <Evidence approvalId={approval.approvalId} refs={approval.evidenceRefs} />
          )}
        </section>
      </div>

      <aside className="approval__decide" aria-label="Decision">
        <Card
          level={2}
          tone={
            decision === undefined
              ? open
                ? 'plain'
                : 'warn'
              : decision.verdict === 'approve'
                ? 'allow'
                : 'deny'
          }
          // The stamp says approved or rejected; the title does not say it again.
          title={decision === undefined ? 'Your decision' : 'The decision'}
          aside={
            <Stamp
              kind={APPROVAL_STAMP[approval.state].kind}
              label={
                open ? `Waiting for ${roleLabel(approval.requiredRole)}` : APPROVAL_STAMP[approval.state].word
              }
            />
          }
        >
          {decision !== undefined ? (
            <>
              {decision.reason === undefined ? (
                <p className="soft">No reason was given.</p>
              ) : (
                <p>“{decision.reason}”</p>
              )}
              <p className="small soft">
                By {personName(decision.decidedBy)} on {formatDateTime(decision.decidedAt)}
              </p>
            </>
          ) : open ? (
            <form
              className="stack"
              aria-label="Your decision"
              onSubmit={(event: FormEvent) => {
                event.preventDefault();
                void send('approve');
              }}
            >
              <p className="small soft">Expires {formatDateTime(approval.expiresAt)}</p>
              <TextArea
                label="Your reason"
                hint="Optional when you approve. Needed to reject: it is kept in the audit trail and shown in the run log."
                value={reason}
                maxLength={1000}
                error={reasonError}
                disabled={!detail.canDecide}
                onChange={(event) => setReason(event.target.value)}
              />
              {detail.canDecide ? null : (
                <p className="note note--warn">
                  <strong>You cannot decide this request.</strong>{' '}
                  {detail.cannotDecideReason ?? 'Your role does not allow it.'}
                </p>
              )}
              {decide.error === undefined ? null : (
                <ErrorNote what="Your decision was not recorded." error={decide.error} />
              )}
              <div className="row">
                <Button variant="primary" type="submit" busy={decide.pending} disabled={!detail.canDecide}>
                  Approve
                </Button>
                <Button
                  variant="danger"
                  disabled={!detail.canDecide || decide.pending}
                  onClick={() => void send('reject')}
                >
                  Reject
                </Button>
              </div>
            </form>
          ) : (
            <p>This request ended without a decision.</p>
          )}
          {decision === undefined ? (
            <p className="small">
              <Link to={`/run/${approval.runId}`}>Open the run log</Link>
            </p>
          ) : (
            <div>
              <Link to={`/run/${approval.runId}`} className={buttonClass('primary')}>
                Back to the run log
              </Link>
            </div>
          )}
        </Card>
      </aside>
    </div>
  );
}

export function ApprovalScreen() {
  const { approvalId } = useParams();
  const { environment } = useServices();
  const detail = useRoute('getApproval', approvalId === undefined ? null : { params: { approvalId } });
  const me = useRoute('me', {});
  const tools = useRoute('listTools', { query: { environment } });
  const approval = detail.data?.approval;
  const limit =
    approval?.limitAttr === undefined ? undefined : me.data?.membership.attributes[approval.limitAttr];
  const toolName = approval?.action?.tool;
  const decided = approval !== undefined && approval.state !== 'pending' && approval.state !== 'escalated';

  return (
    <Page
      title={approval?.summary ?? 'Approval request'}
      lead={
        decided
          ? 'One decision about one exact action, as it was asked. What the run did next is in its log.'
          : 'One decision about one exact action. Nothing else changes if you approve it.'
      }
    >
      <Async query={detail} what="The approval request" skeleton={<Skeleton lines={8} />}>
        {(data) => (
          <ApprovalDecision
            detail={data}
            limitMinor={typeof limit === 'number' ? limit : undefined}
            tool={tools.data?.tools.find((candidate) => candidate.mcpName === toolName)}
          />
        )}
      </Async>
    </Page>
  );
}
