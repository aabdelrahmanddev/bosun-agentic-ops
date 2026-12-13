import { type ReactNode, useEffect } from 'react';
import './Page.css';

export interface PageProps {
  /** The screen's one `h1`. */
  title: string;
  /** The sentence under the title: what this stage is for. */
  lead: string;
  /** The screen's primary action, at the trailing edge of the title. */
  action?: ReactNode;
  children: ReactNode;
}

export function Page({ title, lead, action, children }: PageProps) {
  useEffect(() => {
    document.title = `${title} · Bosun`;
  }, [title]);

  return (
    <div className="page">
      <header className="page__head">
        <div className="page__titles">
          <h1 className="page__title">{title}</h1>
          <p className="lead">{lead}</p>
        </div>
        {action}
      </header>
      {children}
    </div>
  );
}
