import { isPlatformError } from '@bosun/contracts';
import type { ReactNode } from 'react';
import { Button } from './Button.tsx';
import './States.css';

export interface EmptyStateProps {
  title: string;
  /** What to do next, in a sentence. */
  children: ReactNode;
  /** The next step as a control, when there is one. */
  action?: ReactNode;
}

/** Nothing here yet. Says what to do next (DESIGN.md, "Honest states"). */
export function EmptyState({ title, children, action }: EmptyStateProps) {
  return (
    <div className="empty">
      <p className="empty__title">{title}</p>
      <p className="empty__body">{children}</p>
      {action}
    </div>
  );
}

export interface SkeletonProps {
  /** Number of text lines to hold the place of. */
  lines?: number;
  /** Hold the place of a block (a card, the graph) instead of lines. */
  block?: boolean;
}

/** Loading keeps the layout: grey bars where the text will be, and one status line for screen readers. */
export function Skeleton({ lines = 3, block = false }: SkeletonProps) {
  return (
    <div className="skeleton" role="status">
      <span className="sr-only">Loading</span>
      {block ? (
        <span className="skeleton__block" aria-hidden="true" />
      ) : (
        Array.from({ length: lines }, (_unused, index) => (
          // biome-ignore lint/suspicious/noArrayIndexKey: the bars are identical and never reorder.
          <span key={index} className="skeleton__line" aria-hidden="true" />
        ))
      )}
    </div>
  );
}

const ADVICE: Partial<Record<string, string>> = {
  unauthenticated: 'Your session has ended. Sign in again.',
  forbidden: 'Your role does not allow this. Ask the workspace owner for access.',
  not_found: 'It does not exist in this workspace, or it was removed.',
  rate_limited: 'Too many requests at once. Wait a moment and try again.',
  upstream_timeout: 'The server did not answer in time. Try again.',
  internal:
    'Something failed on our side. Try again; if it keeps failing, tell support the time it happened.',
};

/** What an error says to a person: the server's own sentence when it has one, and what they can do. */
export function describeError(error: unknown): { message: string; advice: string | undefined } {
  if (isPlatformError(error)) {
    return { message: error.message, advice: ADVICE[error.code] };
  }
  return { message: 'An unexpected error occurred.', advice: ADVICE.internal };
}

export interface ErrorNoteProps {
  /** What failed, as a sentence: "The connections could not be loaded." */
  what: string;
  error: unknown;
  /**
   * The error in the screen's own words, when the screen knows more than the server's sentence (a gate that
   * names ids the screen can show by title). It already says what to do, so no advice is added.
   */
  message?: string | undefined;
  onRetry?: (() => void) | undefined;
}

/** An error says what failed and what the person can do. */
export function ErrorNote({ what, error, message: own, onRetry }: ErrorNoteProps) {
  const described = describeError(error);
  const message = own ?? described.message;
  const advice = own === undefined ? described.advice : undefined;
  return (
    <div className="errornote" role="alert">
      <p className="errornote__what">{what}</p>
      <p>{message}</p>
      {advice === undefined || advice === message ? null : <p className="errornote__advice">{advice}</p>}
      {onRetry === undefined ? null : <Button onClick={onRetry}>Try again</Button>}
    </div>
  );
}

/** The part of a query a view needs. Matches the result of `useQuery`. */
export interface Loadable<Data> {
  status: 'loading' | 'error' | 'ready';
  data: Data | undefined;
  error: unknown;
  refetch: () => void;
}

export interface AsyncProps<Data> {
  query: Loadable<Data>;
  /** What is being loaded, for the error sentence: "The connections". */
  what: string;
  skeleton?: ReactNode;
  children: (data: Data) => ReactNode;
}

/** The three honest states of anything that is fetched: a skeleton, an error with a retry, or the thing. */
export function Async<Data>({ query, what, skeleton, children }: AsyncProps<Data>) {
  if (query.status === 'ready' && query.data !== undefined) {
    return <>{children(query.data)}</>;
  }
  if (query.status === 'error') {
    return <ErrorNote what={`${what} could not be loaded.`} error={query.error} onRetry={query.refetch} />;
  }
  return <>{skeleton ?? <Skeleton />}</>;
}
