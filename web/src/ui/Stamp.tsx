import './Stamp.css';

export type StampKind =
  'allowed' | 'blocked' | 'waiting' | 'verified' | 'proven_per_call' | 'analysed' | 'tested' | 'neutral';

const WORDS: Record<StampKind, string> = {
  allowed: 'Allowed',
  blocked: 'Blocked',
  waiting: 'Waiting',
  verified: 'Verified',
  proven_per_call: 'Proven per call',
  analysed: 'Analysed',
  tested: 'Tested',
  neutral: '',
};

/** What each assurance label claims, in a sentence. Shown as the stamp's title and next to it in drawers. */
export const ASSURANCE_MEANING: Record<'verified' | 'proven_per_call' | 'analysed' | 'tested', string> = {
  verified: 'Proven for every sequence of calls in a run, by a pack engineer.',
  proven_per_call: 'Proven automatically for every possible input of one call.',
  analysed: 'Validated when created and replayed against recorded calls. Not proven.',
  tested: 'Replayed against recorded and generated sequences, under a verified ceiling. Not proven.',
};

/** The mark differs per kind as well as the colour: a tick, a bar, a ring, a double tick, a dashed ring. */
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
