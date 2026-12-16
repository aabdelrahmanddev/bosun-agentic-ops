import { type KeyboardEvent, useRef } from 'react';
import { Link } from 'react-router';
import './CourseLine.css';

export interface Waypoint {
  id: string;
  label: string;
  /** Where the waypoint leads. */
  to: string;
  /** The tenant has done what this stage asks for. */
  done: boolean;
  /** Something at this stage is waiting on a person. The ring breathes; the text says so. */
  waiting?: boolean;
}

export interface CourseLineProps {
  waypoints: readonly Waypoint[];
  /** Id of the waypoint the person is on. `undefined` off the course (the approvals inbox). */
  current: string | undefined;
}

/** The state of a waypoint in words, for assistive technology and for tests. Colour is never the only carrier. */
export function waypointStateText(waypoint: Waypoint, current: string | undefined): string {
  const parts = [
    waypoint.id === current ? 'current stage' : undefined,
    waypoint.done ? 'completed' : 'not completed',
    waypoint.waiting === true ? 'waiting on a person' : undefined,
  ];
  return parts.filter((part) => part !== undefined).join(', ');
}

const KEY_STEPS: Readonly<Record<string, (index: number, count: number) => number>> = {
  ArrowRight: (index, count) => Math.min(index + 1, count - 1),
  ArrowLeft: (index) => Math.max(index - 1, 0),
  Home: () => 0,
  End: (_index, count) => count - 1,
};

/**
 * The only navigation of the app: six waypoints on one line. Completed waypoints are filled and ticked, the
 * current one is ringed, later ones are hollow. Tab reaches each waypoint; the arrow keys, Home and End move
 * along the line.
 */
export function CourseLine({ waypoints, current }: CourseLineProps) {
  const list = useRef<HTMLOListElement>(null);

  const onKeyDown = (event: KeyboardEvent<HTMLOListElement>) => {
    const step = KEY_STEPS[event.key];
    const links = Array.from(list.current?.querySelectorAll<HTMLAnchorElement>('a') ?? []);
    const active = document.activeElement;
    const index = active instanceof HTMLAnchorElement ? links.indexOf(active) : -1;
    if (step === undefined || index < 0) {
      return;
    }
    event.preventDefault();
    links[step(index, links.length)]?.focus();
  };

  return (
    <nav className="course" aria-label="Journey">
      <ol className="course__line" ref={list} onKeyDown={onKeyDown}>
        {waypoints.map((waypoint, index) => {
          const isCurrent = waypoint.id === current;
          const previous = waypoints[index - 1];
          return (
            <li
              key={waypoint.id}
              className="course__stop"
              data-done={waypoint.done}
              data-current={isCurrent}
              data-waiting={waypoint.waiting === true}
              data-travelled={previous?.done === true}
            >
              <Link to={waypoint.to} className="course__link" aria-current={isCurrent ? 'step' : undefined}>
                <span className="course__dot" aria-hidden="true">
                  {waypoint.done ? (
                    <svg viewBox="0 0 16 16" focusable="false" aria-hidden="true">
                      <path d="M4 8.5 7 11.5 12 5" />
                    </svg>
                  ) : null}
                </span>
                <span className="course__label">{waypoint.label}</span>
                <span className="sr-only">, {waypointStateText(waypoint, current)}</span>
              </Link>
            </li>
          );
        })}
      </ol>
    </nav>
  );
}
