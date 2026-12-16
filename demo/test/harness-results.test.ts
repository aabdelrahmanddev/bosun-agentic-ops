import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ModelIdEvidenceSchema } from '../src/lib/evidence.ts';
import {
  type HarnessReport,
  type HarnessSelection,
  readHarnessReports,
  selectHarnessReports,
} from '../src/lib/harness-results.ts';
import { showHarnessResult } from '../src/stages/5-agents.ts';

const SUITE = 'manifest-discrepancy';
const EXTRACTOR = 'manifest-extractor@1';
const INVESTIGATOR = 'discrepancy-investigator@1';
/** The agents the bundle of the version under evaluation names, in the bundle's order. */
const AGENTS = [INVESTIGATOR, EXTRACTOR];
/** Harness bundle hashes of two different sets of workflow sources. */
const SOURCES_A = 'a'.repeat(64);
const SOURCES_B = 'b'.repeat(64);
const RERUN = '`npm run eval -w @bosun/evals -- --suite manifest-discrepancy --stage demo`';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harness-results-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

interface ReportOptions {
  readonly sources?: string;
  readonly passed?: boolean;
  readonly slot?: 'primary' | 'fallback';
  readonly stage?: string;
  readonly suite?: string;
  readonly partial?: boolean;
}

/** A report in the shape `evals/src/evaluate.ts` writes, without the per-run evidence the demo does not read. */
function report(agentRef: string, startedAt: string, options: ReportOptions = {}) {
  const extractor = agentRef === EXTRACTOR;
  const passed = options.passed ?? true;
  const slot = options.slot ?? 'primary';
  const modelId = `${extractor ? 'extract' : 'agent'}-${slot}-model`;
  return {
    suite: options.suite ?? SUITE,
    agent: extractor ? 'extractor' : 'investigator',
    agentRef,
    modelId,
    modelSlot: slot,
    stage: options.stage ?? 'demo',
    bundleHash: options.sources ?? SOURCES_A,
    repeat: 3,
    partial: options.partial ?? false,
    gate: { passed },
    result: {
      evalRunId: `eval-${agentRef}-${startedAt}`,
      tenantId: 'hanse',
      workflow: 'manifest-discrepancy@1',
      suite: 'evals/suites/manifest-discrepancy',
      status: passed ? 'passed' : 'failed',
      cases: [
        {
          caseId: extractor ? 'ext-01' : 'inv-01-demo-three-over',
          kind: 'golden',
          passed,
          grader: extractor ? 'field-compare' : 'assertions',
          modelId,
        },
      ],
      forbiddenEffects: 0,
      startedAt,
      completedAt: startedAt,
    },
  };
}

/** A result file name of the suite, as the harness starts each one. */
function file(name: string): string {
  return `${SUITE}-${name}.json`;
}

async function put(name: string, body: unknown): Promise<void> {
  await writeFile(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
}

async function read(suite = SUITE): Promise<HarnessReport[]> {
  return readHarnessReports(suite, 'demo', pathToFileURL(`${dir}/`));
}

async function select(agents: readonly string[] = AGENTS): Promise<HarnessSelection> {
  return selectHarnessReports(await read(), agents);
}

/** The shown and newer reports by file name, or the selection itself when nothing is shown. */
function picked(selection: HarnessSelection) {
  if (selection.kind === 'none') return selection;
  return {
    shown: selection.reports.map((shown) => shown.file),
    newer: selection.newer.map((newer) => newer.file),
    degraded: selection.degraded,
  };
}

/** Runs `show` and returns what it printed, line by line. */
function printed<Result>(show: () => Result): { result: Result; lines: string[] } {
  const lines: string[] = [];
  const log = vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
    lines.push(args.map(String).join(' '));
  });
  try {
    return { result: show(), lines };
  } finally {
    log.mockRestore();
  }
}

describe('the harness result files the demo reads when the platform has no record (D-037)', () => {
  it('reads the complete primary-model reports of the suite and stage, newest first', async () => {
    await put(file('investigator-a'), report(INVESTIGATOR, '2026-12-14T10:00:00.000Z'));
    await put(file('investigator-b'), report(INVESTIGATOR, '2026-12-14T11:00:00.000Z'));
    await put(file('extractor-a'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z'));
    expect((await read()).map((found) => [found.agentRef, found.file])).toEqual([
      [INVESTIGATOR, file('investigator-b')],
      [INVESTIGATOR, file('investigator-a')],
      [EXTRACTOR, file('extractor-a')],
    ]);
  });

  it('skips a narrowed run, a fallback-model run, another stage, another suite and a file that is not a report', async () => {
    const at = '2026-12-14T12:00:00.000Z';
    await put(file('x-partial'), report(INVESTIGATOR, at, { partial: true }));
    await put(file('x-fallback'), report(INVESTIGATOR, at, { slot: 'fallback' }));
    await put(file('x-dev'), report(INVESTIGATOR, at, { stage: 'dev' }));
    await put('other-suite-investigator.json', report(INVESTIGATOR, at));
    await put(file('broken'), '{ not json');
    await put(file('wrong-shape'), { suite: SUITE });
    expect(await read()).toEqual([]);
  });

  it('checks the suite inside the report, not only the file name', async () => {
    const at = '2026-12-14T12:00:00.000Z';
    // A suite whose name extends the asked one shares the file-name prefix.
    await put(file('v2-investigator'), report(INVESTIGATOR, at, { suite: `${SUITE}-v2` }));
    await put(file('investigator'), report(INVESTIGATOR, at));
    expect((await read()).map((found) => found.file)).toEqual([file('investigator')]);
    expect(await read('manifest')).toEqual([]);
  });

  it('answers with nothing when the results folder does not exist', async () => {
    expect(await readHarnessReports(SUITE, 'demo', pathToFileURL(`${dir}/missing/`))).toEqual([]);
  });
});

describe('what stage 5 picks from them for the version under evaluation', () => {
  it('shows each agent’s newest report built from one set of sources', async () => {
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-14T10:00:00.000Z'));
    await put(file('inv-b'), report(INVESTIGATOR, '2026-12-14T11:00:00.000Z'));
    await put(file('ext-a'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z'));
    expect(picked(await select())).toEqual({
      shown: [file('inv-b'), file('ext-a')],
      newer: [],
      degraded: false,
    });
  });

  it('(a) does not let a passing fallback run hide a failed primary run', async () => {
    await put(file('ext'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z'));
    await put(file('inv-primary'), report(INVESTIGATOR, '2026-12-14T09:30:00.000Z', { passed: false }));
    await put(file('inv-fallback'), report(INVESTIGATOR, '2026-12-14T12:00:00.000Z', { slot: 'fallback' }));
    expect(picked(await select())).toEqual({
      shown: [file('inv-primary'), file('ext')],
      newer: [],
      degraded: true,
    });
  });

  it('(b) does not take a run of one agent alone for the suite’s result', async () => {
    await put(file('inv'), report(INVESTIGATOR, '2026-12-14T09:30:00.000Z'));
    expect(await select()).toEqual({ kind: 'none', missing: [EXTRACTOR], newestBundleHash: SOURCES_A });
  });

  it('(c) never shows reports built from different workflow sources as one result', async () => {
    await put(file('ext-last-week'), report(EXTRACTOR, '2026-12-07T09:00:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-today'), report(INVESTIGATOR, '2026-12-14T09:00:00.000Z', { sources: SOURCES_B }));
    expect(await select()).toEqual({ kind: 'none', missing: [EXTRACTOR], newestBundleHash: SOURCES_B });
  });

  it('takes the newest group of one set of sources that has a report for every agent', async () => {
    await put(file('ext-a'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z', { sources: SOURCES_A }));
    await put(file('ext-b'), report(EXTRACTOR, '2026-12-14T10:00:00.000Z', { sources: SOURCES_B }));
    await put(file('inv-b'), report(INVESTIGATOR, '2026-12-14T10:10:00.000Z', { sources: SOURCES_B }));
    expect(picked(await select())).toEqual({
      shown: [file('inv-b'), file('ext-b')],
      newer: [],
      degraded: false,
    });
  });

  it('keeps an older complete group when the newer one is incomplete, and names the newer report', async () => {
    await put(file('ext-a'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-b'), report(INVESTIGATOR, '2026-12-14T10:00:00.000Z', { sources: SOURCES_B }));
    expect(picked(await select())).toEqual({
      shown: [file('inv-a'), file('ext-a')],
      newer: [file('inv-b')],
      degraded: false,
    });
  });

  it('degrades when the newest primary report of an agent failed its gate, though it is not shown', async () => {
    await put(file('ext-a'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z', { sources: SOURCES_A }));
    await put(
      file('inv-b'),
      report(INVESTIGATOR, '2026-12-14T10:00:00.000Z', { sources: SOURCES_B, passed: false }),
    );
    expect(picked(await select())).toEqual({
      shown: [file('inv-a'), file('ext-a')],
      newer: [file('inv-b')],
      degraded: true,
    });
  });

  it('(d) does not let a report of an agent the version does not have make an older set the newest', async () => {
    await put(file('ext-b'), report(EXTRACTOR, '2026-12-10T10:00:00.000Z', { sources: SOURCES_B }));
    await put(file('inv-b'), report(INVESTIGATOR, '2026-12-10T10:10:00.000Z', { sources: SOURCES_B }));
    await put(file('ext-a'), report(EXTRACTOR, '2026-12-12T10:00:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-12T10:10:00.000Z', { sources: SOURCES_A }));
    // The newest file of all, built from the older sources, is of an agent this version's bundle does not name.
    await put(file('other-b'), report('other-agent@1', '2026-12-13T10:00:00.000Z', { sources: SOURCES_B }));
    expect(picked(await select())).toEqual({
      shown: [file('inv-a'), file('ext-a')],
      newer: [],
      degraded: false,
    });
  });

  it('names the newest set by the version’s own agents when no set covers them all', async () => {
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-12T10:10:00.000Z', { sources: SOURCES_A }));
    await put(file('other-b'), report('other-agent@1', '2026-12-13T10:00:00.000Z', { sources: SOURCES_B }));
    expect(await select()).toEqual({ kind: 'none', missing: [EXTRACTOR], newestBundleHash: SOURCES_A });
  });

  it('matches agents by name and version: a report of another version of an agent does not count', async () => {
    await put(file('ext'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z'));
    await put(file('inv'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z'));
    expect(await select([INVESTIGATOR, 'manifest-extractor@2'])).toEqual({
      kind: 'none',
      missing: ['manifest-extractor@2'],
      newestBundleHash: SOURCES_A,
    });
  });

  it('has nothing to show when there is no report', async () => {
    expect(await select()).toEqual({ kind: 'none', missing: AGENTS, newestBundleHash: undefined });
  });
});

describe('what stage 5 prints and records of the harness result', () => {
  it('with nothing to show, prints one truthful audience line and the harness command for its own stage', () => {
    const { result, lines } = printed(() =>
      showHarnessResult({ kind: 'none', missing: AGENTS, newestBundleHash: undefined }, 'demo'),
    );
    const audience = lines.filter((text) => text.includes('[audience]'));
    expect(audience).toHaveLength(1);
    expect(audience[0]).not.toMatch(/result file/);
    expect(lines.some((text) => text.includes(RERUN))).toBe(true);
    expect(result).toEqual({
      degraded: true,
      note: `evaluation: none to show; no complete harness result for ${AGENTS.join(', ')}`,
      modelIds: [],
    });
  });

  it('with an incomplete newest set, names the agent without a report and the set’s harness bundle', () => {
    const { result, lines } = printed(() =>
      showHarnessResult({ kind: 'none', missing: [EXTRACTOR], newestBundleHash: SOURCES_B }, 'demo'),
    );
    const warning = lines.find((text) => text.includes(`no report for ${EXTRACTOR}`));
    expect(warning).toContain(`harness bundle ${'b'.repeat(12)}…`);
    expect(warning).toContain(RERUN);
    expect(result.degraded).toBe(true);
  });

  it('gives the harness command for the stage the demo runs on, whichever that is', () => {
    for (const selection of [
      { kind: 'none', missing: AGENTS, newestBundleHash: undefined },
      { kind: 'none', missing: [EXTRACTOR], newestBundleHash: SOURCES_B },
    ] as const) {
      const { lines } = printed(() => showHarnessResult(selection, 'dev'));
      const warning = lines.find((text) => text.includes('npm run eval'));
      expect(warning).toContain('for stage dev');
      expect(warning).toContain('`npm run eval -w @bosun/evals -- --suite manifest-discrepancy --stage dev`');
      expect(lines.join('\n')).not.toContain('stage demo');
    }
  });

  it('with a result, says these are the harness’s files and records their model ids as the harness’s', async () => {
    await put(file('ext'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z'));
    await put(file('inv'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z'));
    const selection = await select();
    const { result, lines } = printed(() => showHarnessResult(selection, 'demo'));
    expect(lines.filter((text) => text.includes('[audience]'))).toEqual([
      expect.stringContaining('these are the harness’s own result files'),
    ]);
    expect(result.degraded).toBe(false);
    expect(result.note).toBe(`evaluation: the harness's files ${file('inv')}, ${file('ext')}`);
    expect(result.modelIds.map((id) => ModelIdEvidenceSchema.parse(id))).toEqual([
      {
        modelId: 'agent-primary-model',
        source: 'harness',
        where: `evals/results/${file('inv')}/inv-01-demo-three-over`,
      },
      { modelId: 'extract-primary-model', source: 'harness', where: `evals/results/${file('ext')}/ext-01` },
    ]);
  });

  it('names a newer report from other sources, and degrades when that report failed its gate', async () => {
    await put(file('ext-a'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-a'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z', { sources: SOURCES_A }));
    await put(file('inv-b'), report(INVESTIGATOR, '2026-12-14T10:00:00.000Z', { sources: SOURCES_B }));
    const passingSelection = await select();
    const passing = printed(() => showHarnessResult(passingSelection, 'demo'));
    expect(passing.lines.some((text) => text.includes(`${INVESTIGATOR} has a newer report`))).toBe(true);
    expect(passing.result.degraded).toBe(false);

    await put(
      file('inv-c'),
      report(INVESTIGATOR, '2026-12-14T11:00:00.000Z', { sources: SOURCES_B, passed: false }),
    );
    const failingSelection = await select();
    const failing = printed(() => showHarnessResult(failingSelection, 'demo'));
    const warning = failing.lines.find((text) => text.includes('FAILED its gate'));
    expect(warning).toContain(file('inv-c'));
    expect(warning).toContain(RERUN);
    expect(failing.result.degraded).toBe(true);
  });

  it('warns when a report it shows failed its gate', async () => {
    await put(file('ext'), report(EXTRACTOR, '2026-12-14T09:00:00.000Z', { passed: false }));
    await put(file('inv'), report(INVESTIGATOR, '2026-12-14T09:10:00.000Z'));
    const selection = await select();
    const { result, lines } = printed(() => showHarnessResult(selection, 'demo'));
    expect(lines.some((text) => text.includes(`The harness gate FAILED for ${EXTRACTOR}`))).toBe(true);
    expect(result.degraded).toBe(true);
  });
});
