import { ENVIRONMENTS, type Environment } from '@bosun/contracts';
import { useEffect, useRef } from 'react';
import { Link, Outlet, useLocation } from 'react-router';
import { useRoute } from '../api/hooks.ts';
import { CourseLine } from '../ui/CourseLine.tsx';
import { Async, Skeleton } from '../ui/States.tsx';
import { stageOfPath, useJourney } from './journey.ts';
import { useServices } from './services.ts';
import { useTheme } from './theme.ts';
import './Shell.css';

const THEME_WORD = { system: 'Match system', light: 'Light', dark: 'Dark' } as const;

function isEnvironment(value: string): value is Environment {
  return ENVIRONMENTS.some((environment) => environment === value);
}

/** The frame of every signed-in screen: the course line on top, the screen, and a quiet footer. */
export function Shell() {
  const { environment, setEnvironment, stage, signOut } = useServices();
  const me = useRoute('me', {});
  const journey = useJourney();
  const { pathname } = useLocation();
  const { theme, cycle } = useTheme();
  const main = useRef<HTMLElement>(null);
  const firstPath = useRef(pathname);

  // A new screen starts at its top, and assistive technology starts reading there.
  useEffect(() => {
    if (firstPath.current === pathname) {
      return;
    }
    firstPath.current = pathname;
    window.scrollTo(0, 0);
    main.current?.focus();
  }, [pathname]);

  return (
    <div className="shell">
      <a className="shell__skip" href="#main">
        Skip to the content
      </a>
      <header className="shell__head">
        <Link to="/" className="shell__brand" aria-label="Bosun, home">
          <svg viewBox="0 0 28 16" aria-hidden="true" focusable="false">
            <path d="M1 8H17" />
            <circle cx="22" cy="8" r="4.5" />
          </svg>
          Bosun
        </Link>
        <CourseLine waypoints={journey.waypoints} current={stageOfPath(pathname)} />
        <Link
          to="/approvals"
          className="shell__inbox"
          aria-current={pathname.startsWith('/approvals') ? 'page' : undefined}
        >
          Approvals
          {journey.pendingApprovals > 0 ? (
            <span className="shell__badge">
              {journey.pendingApprovals}
              <span className="sr-only"> waiting for a decision</span>
            </span>
          ) : null}
        </Link>
      </header>

      <main id="main" className="shell__main" tabIndex={-1} ref={main}>
        <Async query={me} what="Your workspace" skeleton={<Skeleton lines={4} />}>
          {() => <Outlet />}
        </Async>
      </main>

      <footer className="shell__foot">
        <p className="shell__who">
          {me.data === undefined ? null : (
            <>
              <strong>{me.data.tenant.name}</strong> · {me.data.membership.displayName}
            </>
          )}
        </p>
        <div className="shell__footlinks">
          {me.data !== undefined && me.data.environments.length > 1 ? (
            <label className="shell__env">
              Environment
              <select
                value={environment}
                onChange={(event) => {
                  if (isEnvironment(event.target.value)) {
                    setEnvironment(event.target.value);
                  }
                }}
              >
                {me.data.environments.map((name) => (
                  <option key={name} value={name}>
                    {name}
                  </option>
                ))}
              </select>
            </label>
          ) : (
            <span>Environment: {environment}</span>
          )}
          <span>Stage: {stage}</span>
          <a href="/architecture/index.html" target="_blank" rel="noreferrer">
            Architecture
          </a>
          <button type="button" className="btn btn--link" onClick={cycle}>
            Theme: {THEME_WORD[theme]}
          </button>
          <button type="button" className="btn btn--link" onClick={signOut}>
            Sign out
          </button>
        </div>
      </footer>
    </div>
  );
}
