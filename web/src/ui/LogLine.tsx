import type { ReactNode } from 'react';
import './LogLine.css';

export type LogTone = 'step' | 'plain' | 'allow' | 'deny' | 'warn' | 'done';

export interface LogLineProps {
  /** Names the list for assistive technology: "Run log". */
  label: string;
  children: ReactNode;
}

/** The course line turned vertical: entries are added at the end as they happen. */
export function LogLine({ label, children }: LogLineProps) {
  return (
    <ol className="logline" aria-label={label}>
      {children}
    </ol>
  );
}

export interface LogEntryProps {
  tone?: LogTone;
  /** The heading row. Left out when the entry's content brings its own heading (a decision card). */
  title?: ReactNode;
  /** Trailing meta of the heading row: a time, a duration. */
  meta?: ReactNode;
  children?: ReactNode;
}

export function LogEntry({ tone = 'plain', title, meta, children }: LogEntryProps) {
  return (
    <li className={`logentry logentry--${tone}`}>
      <span className="logentry__dot" aria-hidden="true" />
      <div className="logentry__body">
        {title === undefined ? null : (
          <div className="logentry__head">
            <div className="logentry__title">{title}</div>
            {meta === undefined ? null : <div className="logentry__meta">{meta}</div>}
          </div>
        )}
        {children}
      </div>
    </li>
  );
}
