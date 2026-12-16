import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/** Every TypeScript file under `dir`, recursively. */
function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory()
      ? sources(join(dir, entry.name))
      : entry.name.endsWith('.ts')
        ? [join(dir, entry.name)]
        : [],
  );
}

const SRC = join(import.meta.dirname, '..', 'src');

describe('source boundary', () => {
  it('nothing in src imports from a test directory, so no model stub can reach a deployed function', () => {
    const offenders = sources(SRC).filter((file) =>
      /from\s+['"][^'"]*\/test\//.test(readFileSync(file, 'utf8')),
    );
    expect(offenders).toEqual([]);
  });

  it('the only model implementation in src calls Bedrock', () => {
    const models = sources(SRC).filter((file) =>
      /implements Model\b|:\s*Model\s*=|\):\s*Model\s*{/.test(readFileSync(file, 'utf8')),
    );
    expect(models.map((file) => file.slice(SRC.length + 1))).toEqual(['adapters/bedrock-model.ts']);
  });
});
