import type { PolicyRecord } from '@bosun/contracts';
import { useEffect, useRef, useState } from 'react';
import { Link } from 'react-router';
import { buttonClass } from '../../ui/Button.tsx';
import { formatDateTime, formatTime, roleLabel } from '../../ui/format.ts';
import { LogEntry, LogLine } from '../../ui/LogLine.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { DecisionCard } from './DecisionCard.tsx';
import './Run.css';
import { type ApprovalItem, announcement, type LogItem } from './logModel.ts';

const APPROVAL_STAMP = {
  waiting: { kind: 'waiting', word: 'Waiting' },
} as const;

/**
 * The moment a person was asked. It is shown as it was then: waiting while nobody has decided, and without a
 * stamp once someone has, because the later entry for the decision carries the outcome.
 */
function ApprovalEntry({ item }: { item: ApprovalItem }) {
  const waiting = item.state === 'waiting';
  return (
    <LogEntry
      tone={waiting ? 'warn' : 'plain'}
      title={
        <span className="row">
          {waiting ? <Stamp kind={APPROVAL_STAMP.waiting.kind} label={APPROVAL_STAMP.waiting.word} /> : null}
          <span>A person is asked: {roleLabel(item.role)}</span>
        </span>
      }
      meta={formatTime(item.time)}
    >
      {item.state === 'waiting' ? (
        <>
          <p className="soft">
            Step {item.stepId} is paused until someone with that role decides. The request expires{' '}
            {formatDateTime(item.expiresAt)}.
          </p>
          <div>
            <Link to={`/approvals/${item.approvalId}`} className={buttonClass('quiet')}>
              Review and decide
            </Link>
          </div>
        </>
      ) : (
        <p>
          <Link to={`/approvals/${item.approvalId}`}>
            {item.state === 'approved' || item.state === 'rejected'
              ? 'See the request and the decision'
              : 'See the request'}
          </Link>
        </p>
      )}
    </LogEntry>
  );
}

export interface RunLogProps {
  items: readonly LogItem[];
  onShowPolicy: (policy: PolicyRecord) => void;
}

/**
 * The run as a line that grows downward. Each event is an entry; a decision is a card. New decisions and
 * approvals are announced through a polite live region, one sentence each, and never twice.
 */
export function RunLog({ items, onShowPolicy }: RunLogProps) {
  const [spoken, setSpoken] = useState('');
  const lastSpoken = useRef(-1);

  useEffect(() => {
    // Only the newest item that has something to say is announced: opening a finished run reads one line.
    const fresh = items.filter((item) => item.seq > lastSpoken.current);
    const last = fresh[fresh.length - 1];
    if (last === undefined) {
      return;
    }
    lastSpoken.current = last.seq;
    const sentence = fresh.map(announcement).findLast((text) => text !== undefined);
    if (sentence !== undefined) {
      setSpoken(sentence);
    }
  }, [items]);

  return (
    <>
      <p className="sr-only" role="status" aria-live="polite">
        {spoken}
      </p>
      <LogLine label="Run log">
        {items.map((item) => {
          if (item.type === 'decision') {
            const { policy } = item;
            return (
              <LogEntry
                key={item.seq}
                tone={item.effect === 'blocked' ? 'deny' : item.uncertain ? 'warn' : 'allow'}
              >
                <DecisionCard
                  decision={item}
                  onShowPolicy={policy === undefined ? undefined : () => onShowPolicy(policy)}
                />
              </LogEntry>
            );
          }
          if (item.type === 'approval') {
            return <ApprovalEntry key={item.seq} item={item} />;
          }
          return (
            <LogEntry key={item.seq} tone={item.tone} title={item.title} meta={formatTime(item.time)}>
              {item.detail === undefined ? null : <p className="small soft">{item.detail}</p>}
            </LogEntry>
          );
        })}
      </LogLine>
    </>
  );
}
