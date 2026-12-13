import type { AssuranceLabel } from '@bosun/contracts';
import './Stamp.css';

export type StampKind =
  'allowed' | 'blocked' | 'waiting' | 'verified' | 'proven_per_call' | 'analysed' | 'tested' | 'neutral';

/**
 * The words of each assurance label. A label is shown as the data carries it and never rounded up: only
 * `verified` says "Verified", and the two labels that are not proofs say so in the stamp itself.
 */
export const ASSURANCE_WORDS: Record<AssuranceLabel, string> = {
  verified: 'Verified',
  proven_per_call: 'Proven per call',
  analysed: 'Analysed, not proven',
  tested: 'Tested, not verified',
};

const WORDS: Record<StampKind, string> = {
  allowed: 'Allowed',
  blocked: 'Blocked',
  waiting: 'Waiting',
  ...ASSURANCE_WORDS,
  neutral: '',
};

/** What each assurance label claims, in a sentence. Shown as the stamp's title and next to it in drawers. */
export const ASSURANCE_MEANING: Record<AssuranceLabel, string> = {
  verified:
    'Proven with AWS Greenlight for every sequence of calls in a run, under the assumptions in the verification report.',
  proven_per_call:
    "Proven automatically for every possible input of one call: inside the pack's ceiling, with the stated property, never failing to evaluate.",
  analysed:
    "Validated when created, checked on a bounded set of calls against the pack's ceiling and the stated property, and replayed. Evidence, not a proof.",
  tested:
    'Tested with the official evaluator on allow and deny cases, and replayed against recorded or synthetic sessions. Not verified and not proven.',
};

/**
 * The mark differs per kind as well as the colour: a tick, a bar, a ring, a double tick, a wave, a dashed ring.
 * The assurance labels also differ in fill: the proofs are green, the evidence is amber; within each pair the
 * stronger claim is filled and the weaker one is an outline (dashed for `tested`).
 */
function Mark({ kind }: { kind: StampKind }) {
  switch (kind) {
    case 'allowed':
    case 'proven_per_call':
      return <path className="stamp__draw" d="M3 8.5 6.5 12 13 4.5" pathLength={1} />;
    case 'verified':
      return (
        <>
          <path className="stamp__draw" d="M1.5 8.5 5 12 10.5 5" pathLength={1} />
          <path className="stamp__draw" d="M8 11 9 12 14.5 5" pathLength={1} />
        </>
      );
    case 'blocked':
      return <path className="stamp__bar" d="M3 8H13" />;
    case 'waiting':
      return <circle className="stamp__ring" cx="8" cy="8" r="5" />;
    case 'analysed':
      return <path d="M2.5 9.5C4 6 6 6 8 8s4 2 5.5-1.5" />;
    case 'tested':
      return <circle cx="8" cy="8" r="5" strokeDasharray="2.6 2.6" />;
    case 'neutral':
      return <circle cx="8" cy="8" r="2" />;
  }
}

export interface StampProps {
  kind: StampKind;
  /** Replaces the default word, for example "Waiting for ops approver". */
  label?: string;
  title?: string;
}

/** How far a policy was checked, in the label's own words, with what the label claims as its title. */
export function AssuranceStamp({ label }: { label: AssuranceLabel }) {
  return <Stamp kind={label} title={ASSURANCE_MEANING[label]} />;
}

export function Stamp({ kind, label, title }: StampProps) {
  return (
    <span className={`stamp stamp--${kind}`} title={title}>
      <svg className="stamp__mark" viewBox="0 0 16 16" aria-hidden="true" focusable="false">
        <Mark kind={kind} />
      </svg>
      {label ?? WORDS[kind]}
    </span>
  );
}
