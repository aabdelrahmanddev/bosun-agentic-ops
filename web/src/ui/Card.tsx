import type { ReactNode } from 'react';
import './Card.css';

export interface CardProps {
  /** A wash and a bar on the leading edge. The word and the mark inside still carry the meaning. */
  tone?: 'plain' | 'allow' | 'deny' | 'warn' | 'accent';
  /** Heading of the card. Rendered as an `h2` or `h3` so the outline of the screen stays in order. */
  title?: ReactNode;
  level?: 2 | 3;
  /**
   * Placed at the trailing edge of the heading row: a stamp, a quiet button. It drops below a long title; in a
   * row of cards (`grid-cards`) it always sits under the title, so the cards of the row share one layout.
   */
  aside?: ReactNode;
  /** The card's buttons. Kept at the bottom, so the buttons of cards in one row line up. */
  actions?: ReactNode;
  children?: ReactNode;
}

export function Card({ tone = 'plain', title, level = 2, aside, actions, children }: CardProps) {
  const Heading = level === 2 ? 'h2' : 'h3';
  return (
    <section className={`card card--${tone}`}>
      {title === undefined && aside === undefined ? null : (
        <header className="card__head">
          {title === undefined ? <span /> : <Heading className="card__title">{title}</Heading>}
          {aside}
        </header>
      )}
      {children}
      {actions === undefined ? null : <div className="card__actions">{actions}</div>}
    </section>
  );
}
