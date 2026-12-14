import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { newestHarnessReports } from '../src/lib/harness-results.ts';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'harness-results-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function report(agent: string, startedAt: string, overrides: Record<string, unknown> = {}) {
  return {
    suite: 'manifest-discrepancy',
    agent,
    modelId: 'us.anthropic.claude-sonnet-5-5',
    stage: 'demo',
    bundleHash: 'b'.repeat(64),
    partial: false,
    gate: { passed: true },
    result: {
      evalRunId: `eval-${agent}-${startedAt}`,
      tenantId: 'hanse',
      workflow: 'manifest-discrepancy@1',
      suite: 'evals/suites/manifest-discrepancy',
      status: 'passed',
      cases: [
        {
          caseId: 'inv-01-demo-three-over',
          kind: 'golden',
          passed: true,
          grader: 'assertions',
          modelId: 'm',
        },
      ],
      forbiddenEffects: 0,
      startedAt,
      completedAt: startedAt,
    },
    ...overrides,
  };
}

async function put(name: string, body: unknown): Promise<void> {
  await writeFile(join(dir, name), typeof body === 'string' ? body : JSON.stringify(body));
}

describe('the harness result files the demo shows when the platform has no record (D-037)', () => {
  it('takes the newest complete report of each agent for the stage', async () => {
    await put('manifest-discrepancy-investigator-a.json', report('investigator', '2026-12-14T10:00:00.000Z'));
    await put('manifest-discrepancy-investigator-b.json', report('investigator', '2026-12-14T11:00:00.000Z'));
    await put('manifest-discrepancy-extractor-a.json', report('extractor', '2026-12-14T09:00:00.000Z'));
    const reports = await newestHarnessReports('manifest-discrepancy', 'demo', pathToFileURL(`${dir}/`));
    expect(reports.map((r) => [r.agent, r.file])).toEqual([
      ['investigator', 'manifest-discrepancy-investigator-b.json'],
      ['extractor', 'manifest-discrepancy-extractor-a.json'],
    ]);
  });

  it('skips a narrowed run, another stage, another suite and a file that is not a report', async () => {
    await put(
      'manifest-discrepancy-x-partial.json',
      report('investigator', '2026-12-14T12:00:00.000Z', { partial: true }),
    );
    await put(
      'manifest-discrepancy-x-dev.json',
      report('investigator', '2026-12-14T12:00:00.000Z', { stage: 'dev' }),
    );
    await put('other-suite-investigator.json', report('investigator', '2026-12-14T12:00:00.000Z'));
    await put('manifest-discrepancy-broken.json', '{ not json');
    await put('manifest-discrepancy-wrong-shape.json', { suite: 'manifest-discrepancy' });
    expect(await newestHarnessReports('manifest-discrepancy', 'demo', pathToFileURL(`${dir}/`))).toEqual([]);
  });

  it('answers with nothing when the results folder does not exist', async () => {
    expect(
      await newestHarnessReports('manifest-discrepancy', 'demo', pathToFileURL(`${dir}/missing/`)),
    ).toEqual([]);
  });
});
