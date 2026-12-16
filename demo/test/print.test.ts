import { describe, expect, it } from 'vitest';
import { describeEvent } from '../src/lib/print.ts';
import { runParked, runResumed } from './support.ts';

/** Keys as the executor gives them to the elements of a `foreach`: position, then a hash of the value. */
const FIRST = '0-aa703123f992a2b6';
const SECOND = '1-2aa38816cd7a52e3';

describe('the timeline line of a wait', () => {
  it('names the element of a foreach on each park and resume, so two waits open at once read apart', () => {
    // The executor's events when two elements of one `Map` wait for an operator together and are answered in
    // the other order (services/executor/test/waits.test.ts): after #47 the run still waits for the first.
    const first = { stepId: 'recheck', itemKey: FIRST };
    const second = { stepId: 'recheck', itemKey: SECOND };
    const lines = [
      runParked(44, 'operator', first),
      runParked(46, 'operator', second),
      runResumed(47, second),
      runResumed(48, first),
    ].map(describeEvent);
    expect(lines).toEqual([
      `# 44 run parked: waiting for operator at recheck[${FIRST}]`,
      `# 46 run parked: waiting for operator at recheck[${SECOND}]`,
      `# 47 run resumed at recheck[${SECOND}]`,
      `# 48 run resumed at recheck[${FIRST}]`,
    ]);
  });

  it('names only the step of a wait outside a foreach, and no place when the event names none', () => {
    expect(describeEvent(runParked(30, 'approval', { stepId: 'release-gate' }))).toBe(
      '# 30 run parked: waiting for approval at release-gate',
    );
    expect(describeEvent(runResumed(31, { stepId: 'release-gate' }))).toBe(
      '# 31 run resumed at release-gate',
    );
    expect(describeEvent(runParked(32, 'model_unavailable'))).toBe(
      '# 32 run parked: waiting for model_unavailable',
    );
    expect(describeEvent(runResumed(33))).toBe('# 33 run resumed');
  });

  it('names the element of a wait whose event names no step, which the contract allows', () => {
    expect(describeEvent(runParked(50, 'operator', { itemKey: FIRST }))).toBe(
      `# 50 run parked: waiting for operator at item ${FIRST}`,
    );
    expect(describeEvent(runResumed(51, { itemKey: FIRST }))).toBe(`# 51 run resumed at item ${FIRST}`);
  });
});
