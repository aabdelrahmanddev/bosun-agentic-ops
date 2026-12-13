import { formatDurationMs, formatTime, toolLabel } from '../../ui/format.ts';
import { Stamp } from '../../ui/Stamp.tsx';
import type { DecisionItem } from './logModel.ts';

export interface DecisionCardProps {
  decision: DecisionItem;
  /** Opens the exact policy. Absent while the decision record has not arrived. */
  onShowPolicy?: (() => void) | undefined;
}

/**
 * One policy decision: Allowed or Blocked, the rule in a sentence, and the policy one click away. The word,
 * the mark and the colour each say the same thing. A decision that needs attention (blocked, or an outcome
 * that is not established) is a tinted card; an ordinary allowed call stays as light as a line of the log.
 */
export function DecisionCard({ decision, onShowPolicy }: DecisionCardProps) {
  const blocked = decision.effect === 'blocked';
  const weight = blocked ? 'blocked' : decision.uncertain ? 'uncertain' : 'allowed';
  const facts = [
    formatTime(decision.time),
    decision.caller,
    decision.outcome,
    decision.latencyMs > 0 ? formatDurationMs(decision.latencyMs) : undefined,
  ];
  return (
    <section className={`decision decision--${weight}`}>
      <header className="decision__head">
        <h3 className="decision__title">
          {toolLabel(decision.tool)}
          {decision.itemKey === undefined ? null : <span className="soft"> · {decision.itemKey}</span>}
        </h3>
        <Stamp kind={blocked ? 'blocked' : 'allowed'} />
      </header>
      <p className="decision__rule">
        {decision.rule ??
          (blocked
            ? 'Blocked by policy. The rule that decided appears here within a minute.'
            : 'Allowed by policy. The rule that decided appears here within a minute.')}
      </p>
      {decision.reason === undefined ? null : (
        <p>
          <strong>Why:</strong> {decision.reason}
        </p>
      )}
      <div className="decision__foot">
        <p className="small soft">{facts.filter((fact) => fact !== undefined).join(' · ')}</p>
        {onShowPolicy === undefined ? null : (
          <button type="button" className="btn btn--link" onClick={onShowPolicy}>
            See the policy
          </button>
        )}
      </div>
    </section>
  );
}
