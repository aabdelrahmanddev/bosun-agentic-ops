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
  // What happened at the system is not established: that is the news, so it leads. On an allowed call it takes
  // the place of the Allowed stamp; on a denied resend of an open write (D-036) both facts stand, side by side.
  const { uncertain } = decision;
  const weight = blocked ? 'blocked' : uncertain ? 'uncertain' : 'allowed';
  const facts = [
    formatTime(decision.time),
    decision.caller,
    uncertain ? undefined : decision.outcome,
    decision.latencyMs > 0 ? formatDurationMs(decision.latencyMs) : undefined,
  ];
  return (
    <section className={`decision decision--${weight}`}>
      <header className="decision__head">
        <h3 className="decision__title">
          {toolLabel(decision.tool)}
          {decision.itemKey === undefined ? null : <span className="soft"> · {decision.itemKey}</span>}
        </h3>
        <span className="decision__stamps">
          {blocked ? <Stamp kind="blocked" /> : null}
          {uncertain ? <Stamp kind="waiting" label="Outcome unknown" /> : null}
          {blocked || uncertain ? null : <Stamp kind="allowed" />}
        </span>
      </header>
      {uncertain ? <p>{decision.outcome}</p> : null}
      <p className={uncertain && !blocked ? 'small soft' : 'decision__rule'}>
        {uncertain && !blocked
          ? `Allowed by policy.${decision.rule === undefined ? '' : ` ${decision.rule}`}`
          : (decision.rule ??
            (blocked
              ? 'Blocked by policy. The rule that decided appears here within a minute.'
              : 'Allowed by policy. The rule that decided appears here within a minute.'))}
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
