import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { describe, expect, it } from 'vitest';
import { CourseLine, type Waypoint, waypointStateText } from '../src/ui/CourseLine.tsx';

const WAYPOINTS: readonly Waypoint[] = [
  { id: 'connect', label: 'Connect', to: '/connect', done: true },
  { id: 'understand', label: 'Understand', to: '/understand', done: true },
  { id: 'describe', label: 'Describe', to: '/describe', done: false },
  { id: 'govern', label: 'Govern', to: '/govern', done: false },
  { id: 'run', label: 'Run', to: '/run', done: false, waiting: true },
  { id: 'learn', label: 'Learn', to: '/learn', done: false },
];

function renderLine(current: string | undefined) {
  render(
    <MemoryRouter>
      <CourseLine waypoints={WAYPOINTS} current={current} />
    </MemoryRouter>,
  );
  return within(screen.getByRole('navigation', { name: 'Journey' }));
}

describe('CourseLine', () => {
  it('draws one link per waypoint, in order', () => {
    const line = renderLine('describe');
    expect(line.getAllByRole('link').map((link) => link.getAttribute('href'))).toEqual(
      WAYPOINTS.map((waypoint) => waypoint.to),
    );
  });

  it('marks the current waypoint for assistive technology and no other', () => {
    const line = renderLine('describe');
    const current = line.getAllByRole('link').filter((link) => link.getAttribute('aria-current') === 'step');
    expect(current).toHaveLength(1);
    expect(current[0]?.textContent).toContain('Describe');
  });

  it('states each waypoint in words, so that colour is not the only carrier', () => {
    const line = renderLine('describe');
    const text = (label: string) => line.getByRole('link', { name: new RegExp(`^${label}`) }).textContent;
    expect(text('Connect')).toBe('Connect, completed');
    expect(text('Describe')).toBe('Describe, current stage, not completed');
    expect(text('Run')).toBe('Run, not completed, waiting on a person');
  });

  it('carries the state of each waypoint as data for the drawing', () => {
    const line = renderLine('describe');
    const stops = line.getAllByRole('listitem');
    const state = (index: number) => {
      const { done, current, waiting, travelled } = stops[index]?.dataset ?? {};
      return { done, current, waiting, travelled };
    };
    expect(state(0)).toEqual({ done: 'true', current: 'false', waiting: 'false', travelled: 'false' });
    // The line into a waypoint is travelled when the waypoint before it is done.
    expect(state(2)).toEqual({ done: 'false', current: 'true', waiting: 'false', travelled: 'true' });
    expect(state(4)).toEqual({ done: 'false', current: 'false', waiting: 'true', travelled: 'false' });
  });

  it('has no current waypoint off the course', () => {
    const line = renderLine(undefined);
    expect(line.getAllByRole('link').every((link) => !link.hasAttribute('aria-current'))).toBe(true);
    expect(waypointStateText(WAYPOINTS[0] ?? { id: '', label: '', to: '', done: false }, undefined)).toBe(
      'completed',
    );
  });

  it('moves along the line with the arrow keys, Home and End, and stops at the ends', () => {
    const line = renderLine('describe');
    const links = line.getAllByRole('link');
    const press = (key: string) => fireEvent.keyDown(document.activeElement ?? document.body, { key });
    links[2]?.focus();

    press('ArrowRight');
    expect(document.activeElement).toBe(links[3]);
    press('ArrowLeft');
    press('ArrowLeft');
    expect(document.activeElement).toBe(links[1]);
    press('End');
    expect(document.activeElement).toBe(links[5]);
    press('ArrowRight');
    expect(document.activeElement).toBe(links[5]);
    press('Home');
    expect(document.activeElement).toBe(links[0]);
    press('ArrowLeft');
    expect(document.activeElement).toBe(links[0]);
  });

  it('leaves other keys to the browser', () => {
    const line = renderLine('describe');
    const link = line.getAllByRole('link')[2];
    link?.focus();
    expect(fireEvent.keyDown(link ?? document.body, { key: 'Tab' })).toBe(true);
    expect(document.activeElement).toBe(link);
  });
});
