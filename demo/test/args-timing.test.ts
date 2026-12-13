import { describe, expect, it } from 'vitest';
import { UsageError } from '../../scripts/lib/common.ts';
import { parseDemoArguments } from '../src/lib/args.ts';
import { againstBudget, budgetFor, DEMO_STAGES, formatDuration, isStageNumber } from '../src/lib/timing.ts';

describe('demo arguments', () => {
  it('runs all eight stages on hanse through the webhook by default', () => {
    expect(parseDemoArguments([])).toEqual({
      fromStage: 1,
      toStage: 8,
      pause: false,
      tenant: 'hanse',
      trigger: 'webhook',
    });
  });

  it('starts at a stage, stops at another and pauses', () => {
    expect(parseDemoArguments(['--stage', '4', '--to', '7', '--pause'])).toMatchObject({
      fromStage: 4,
      toStage: 7,
      pause: true,
    });
  });

  it('accepts --stage=5 and --trigger api', () => {
    expect(parseDemoArguments(['--stage=5', '--trigger', 'api'])).toMatchObject({
      fromStage: 5,
      trigger: 'api',
    });
  });

  it.each([
    [['--stage', '0']],
    [['--stage', '9']],
    [['--stage', '2.5']],
    [['--stage', 'four']],
    [['--stage', '6', '--to', '3']],
    [['--tenant', 'northwind']],
    [['--trigger', 'email']],
    [['--unknown']],
  ])('refuses %j with a usage error (exit 2)', (argv) => {
    expect(() => parseDemoArguments(argv)).toThrow(UsageError);
    try {
      parseDemoArguments(argv);
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      if (error instanceof UsageError) expect(error.exitCode).toBe(2);
    }
  });

  it('answers --help with the usage and exit code 0', () => {
    try {
      parseDemoArguments(['--help']);
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(UsageError);
      if (error instanceof UsageError) {
        expect(error.exitCode).toBe(0);
        expect(error.message).toMatch(/--stage/);
      }
    }
  });
});

describe('stage timing', () => {
  it('has the eight stages of the script, 42 minutes with the 1-minute opening left out', () => {
    expect(DEMO_STAGES.map((stage) => stage.number)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    expect(budgetFor(1, 8)).toBe(42 * 60);
    expect(budgetFor(4, 8)).toBe((5 + 3 + 8 + 8 + 5) * 60);
  });

  it('knows which numbers are stages', () => {
    expect(isStageNumber(1)).toBe(true);
    expect(isStageNumber(8)).toBe(true);
    expect(isStageNumber(0)).toBe(false);
    expect(isStageNumber(9)).toBe(false);
  });

  it('formats durations as m:ss', () => {
    expect(formatDuration(0)).toBe('0:00');
    expect(formatDuration(61_400)).toBe('1:01');
    expect(formatDuration(5 * 60_000)).toBe('5:00');
  });

  it('reads elapsed time against the budget', () => {
    expect(againstBudget(192_000, 240)).toEqual({ within: true, overByMs: 0, text: '3:12 of 4:00' });
    expect(againstBudget(340_000, 300)).toEqual({
      within: false,
      overByMs: 40_000,
      text: '5:40 of 5:00, 0:40 over',
    });
    expect(againstBudget(300_000, 300).within).toBe(true);
  });
});
