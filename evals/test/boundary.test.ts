import { readdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { REPO_ROOT } from './support/suite.ts';

/** No model stub is importable from non-test code: nothing in `src/` reaches into `test/`. */
describe('the source tree', () => {
  const dir = resolve(REPO_ROOT, 'evals/src');
  const files = readdirSync(dir).filter((name) => name.endsWith('.ts'));

  it('imports nothing from test/', () => {
    expect(files.length).toBeGreaterThan(5);
    for (const file of files) {
      const text = readFileSync(resolve(dir, file), 'utf8');
      const specifiers = [...text.matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].map(
        (match) => match[1] ?? '',
      );
      for (const specifier of specifiers) {
        expect(specifier, `${file} imports ${specifier}`).not.toMatch(
          /(^|\/)test(\/|$)|scripted-model|support\//,
        );
      }
    }
  });

  it('has exactly one implementation of the model port, on Bedrock', () => {
    const implementations = files.filter((file) =>
      /implements\s+ModelPort\b/.test(readFileSync(resolve(dir, file), 'utf8')),
    );
    expect(implementations).toEqual(['bedrock.ts']);
  });
});
