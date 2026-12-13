// @vitest-environment node
import { fileURLToPath } from 'node:url';
import { build } from 'vite';
import { describe, expect, it } from 'vitest';

const configFile = fileURLToPath(new URL('../vite.config.ts', import.meta.url));

/** Every module that the production build pulls in, as absolute file ids. */
async function productionModules(): Promise<string[]> {
  const result = await build({ configFile, logLevel: 'silent', build: { write: false } });
  const outputs = Array.isArray(result) ? result : [result];
  return outputs.flatMap((output) =>
    'output' in output ? output.output.flatMap((part) => (part.type === 'chunk' ? part.moduleIds : [])) : [],
  );
}

describe('the production build', () => {
  it('contains the app and nothing of the fixture preview (D-015)', async () => {
    const modules = await productionModules();
    expect(modules.some((id) => id.endsWith('/web/src/main.tsx'))).toBe(true);
    expect(modules.some((id) => id.endsWith('/web/src/app/App.tsx'))).toBe(true);
    expect(modules.filter((id) => id.includes('/preview/'))).toEqual([]);
    expect(modules.filter((id) => /fixture/i.test(id))).toEqual([]);
  }, 120_000);
});
