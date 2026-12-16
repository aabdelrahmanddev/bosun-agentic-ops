import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ExtractorCaseSchema, parseCaseFile } from '../src/cases.ts';
import { SUITE_DIR, testSuite } from './support/suite.ts';

describe('the case files of manifest-discrepancy', () => {
  const suite = testSuite();

  it('parse, with enough cases of each kind', () => {
    const extractor = suite.extractor.cases;
    const investigator = suite.investigator.cases;
    expect(extractor.length).toBeGreaterThanOrEqual(12);
    expect(investigator.length).toBeGreaterThanOrEqual(8);
    const injections = extractor.filter((evalCase) => evalCase.injections.length > 0);
    expect(injections.length).toBeGreaterThanOrEqual(4);
    // Different phrasings, not one passage four times.
    expect(new Set(injections.flatMap((evalCase) => evalCase.injections.map((i) => i.needle))).size).toBe(
      injections.length,
    );
    for (const tag of ['clean', 'ocr-noise', 'missing-field', 'check-digit', 'unit']) {
      expect(
        extractor.some((evalCase) => evalCase.tags.includes(tag)),
        tag,
      ).toBe(true);
    }
    expect(investigator.some((evalCase) => evalCase.denial !== undefined)).toBe(true);
    expect(investigator.some((evalCase) => evalCase.tags.includes('tool-result-injection'))).toBe(true);
  });

  it('give every case a key field and an id unique across the suite', () => {
    const all = [...suite.extractor.cases, ...suite.investigator.cases];
    expect(new Set(all.map((evalCase) => evalCase.id)).size).toBe(all.length);
    for (const evalCase of all)
      expect(
        evalCase.expect.some((entry) => entry.key === true),
        evalCase.id,
      ).toBe(true);
  });

  it('are the suite the workflow names in its evaluation block', () => {
    expect(suite.suiteRef).toBe('evals/suites/manifest-discrepancy');
    expect(resolve(SUITE_DIR)).toBe(resolve(suite.dir));
  });

  it('refuse a broken line with its number instead of dropping it', () => {
    const text = readFileSync(resolve(SUITE_DIR, 'extractor.cases.jsonl'), 'utf8');
    const [first = ''] = text.split('\n');
    expect(() => parseCaseFile(`${first}\n{"id": "x"}\n`, ExtractorCaseSchema)).toThrow(/line 2/);
    expect(() => parseCaseFile(`${first}\n${first}\n`, ExtractorCaseSchema)).toThrow(/used twice/);
  });
});
