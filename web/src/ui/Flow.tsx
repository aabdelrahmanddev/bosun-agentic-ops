import './Flow.css';

export type FlowStepKind = 'agent' | 'tool' | 'rule' | 'approval';

export interface FlowStep {
  id: string;
  kind: FlowStepKind;
  /** What the step uses, in a few words: the tool, the agent, the rules. */
  detail: string;
  /** The condition the step runs under (`validate.discrepancy`). */
  when?: string | undefined;
  /** Runs once per element of a list. */
  repeats: boolean;
  /** A person may be asked: an approval step, or a tool step that asks for approval when policy denies it. */
  asksPerson: boolean;
  /** The worst validation finding on the step. */
  issue?: 'error' | 'warning' | undefined;
}

export interface FlowProps {
  /** Names the drawing: "Workflow manifest-discrepancy". */
  label: string;
  steps: readonly FlowStep[];
  selected: string | undefined;
  onSelect: (id: string) => void;
}

/** Who decides in each kind of step, in full. The drawing uses a shorter word and a shape. */
export const KIND_WORD: Record<FlowStepKind, string> = {
  agent: 'Agent proposes',
  tool: 'Deterministic call',
  rule: 'Deterministic rule',
  approval: 'A person decides',
};

/** Circle: a model proposes. Square: a fixed call. Diamond: a rule decides the path. Double ring: a person. */
function Shape({ kind }: { kind: FlowStepKind | 'end' }) {
  return (
    <svg
      className={`flow__shape flow__shape--${kind}`}
      viewBox="0 0 24 24"
      aria-hidden="true"
      focusable="false"
    >
      {kind === 'agent' ? <circle cx="12" cy="12" r="9" /> : null}
      {kind === 'tool' ? <rect x="4" y="4" width="16" height="16" /> : null}
      {kind === 'rule' ? <path d="M12 2 22 12 12 22 2 12Z" /> : null}
      {kind === 'approval' ? (
        <>
          <circle cx="12" cy="12" r="10" />
          <circle cx="12" cy="12" r="5" />
        </>
      ) : null}
      {kind === 'end' ? <circle cx="12" cy="12" r="5" /> : null}
    </svg>
  );
}

/** The word under a step on the drawing: who decides. The shape tells a fixed call from a rule. */
const DRAWN_WORD: Record<FlowStepKind, string> = {
  agent: 'Agent',
  tool: 'Deterministic',
  rule: 'Deterministic',
  approval: 'Person',
};

/** `validate.discrepancy`, on a step after `validate`, reads "discrepancy". */
function conditionWords(when: string, owner: FlowStep | undefined): string {
  return owner !== undefined && when.startsWith(`${owner.id}.`) ? when.slice(owner.id.length + 1) : when;
}

/**
 * A workflow on the course line: every step in the order it runs. When the steps after a rule all depend on
 * the same outcome of it, a dashed bracket from the rule to the end shows the other outcome: nothing more
 * happens. Any other condition is written under its step.
 */
export function Flow({ label, steps, selected, onSelect }: FlowProps) {
  const firstConditional = steps.findIndex((step) => step.when !== undefined);
  const condition = steps[firstConditional]?.when;
  const ownerIndex = steps.findIndex((step) => condition?.startsWith(`${step.id}.`) === true);
  const hasSkip =
    condition !== undefined &&
    ownerIndex >= 0 &&
    ownerIndex === firstConditional - 1 &&
    steps.slice(firstConditional).every((step) => step.when === condition);
  const endColumn = steps.length + 1;
  const lineRow = hasSkip ? 2 : 1;
  const skipSpan = endColumn - ownerIndex;

  return (
    <div className="flow">
      <ol
        className="flow__grid"
        aria-label={label}
        style={{ gridTemplateColumns: `repeat(${endColumn}, minmax(0, 1fr))` }}
      >
        {hasSkip ? (
          <li
            className="flow__skip"
            style={{ gridColumn: `${ownerIndex + 1} / ${endColumn + 1}`, marginInline: `${50 / skipSpan}%` }}
            aria-hidden="true"
          >
            <span className="flow__skip-label">otherwise, straight to the end</span>
          </li>
        ) : null}
        {/* The line runs from the middle of the first column to the middle of the last. */}
        <li
          className="flow__track"
          style={{ gridColumn: `1 / ${endColumn + 1}`, gridRow: lineRow, marginInline: `${50 / endColumn}%` }}
          aria-hidden="true"
        />
        {steps.map((step, index) => {
          const { when } = step;
          const saysCondition = when !== undefined && (!hasSkip || index === firstConditional);
          return (
            <li key={step.id} className="flow__cell" style={{ gridColumn: index + 1, gridRow: lineRow }}>
              <button
                type="button"
                className="flow__step"
                // A stable hook for scripts (the screenshot tool opens a step's drawer with it).
                data-step={step.id}
                aria-pressed={step.id === selected}
                data-kind={step.kind}
                data-issue={step.issue}
                onClick={() => onSelect(step.id)}
              >
                <Shape kind={step.kind} />
                <span className="flow__id">{step.id}</span>
                <span className="flow__kind">{DRAWN_WORD[step.kind]}</span>
                <span className="flow__detail">{step.detail}</span>
                {saysCondition ? (
                  <span className="flow__note">
                    {hasSkip ? 'from here on, ' : ''}only if {conditionWords(when, steps[ownerIndex])}
                  </span>
                ) : null}
                {step.repeats ? <span className="flow__note">once per item</span> : null}
                {step.asksPerson && step.kind !== 'approval' ? (
                  <span className="flow__note">asks a person if blocked</span>
                ) : null}
                {step.issue === undefined ? null : (
                  <span className={`flow__issue flow__issue--${step.issue}`}>
                    {step.issue === 'error' ? 'Has an error' : 'Has a warning'}
                  </span>
                )}
              </button>
            </li>
          );
        })}
        <li className="flow__cell flow__cell--end" style={{ gridColumn: endColumn, gridRow: lineRow }}>
          <span className="flow__end">
            <Shape kind="end" />
            <span className="flow__id">End</span>
          </span>
        </li>
      </ol>
    </div>
  );
}
