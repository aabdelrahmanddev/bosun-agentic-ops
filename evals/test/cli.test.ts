import { describe, expect, it } from 'vitest';
import { type CliDeps, main, selectModel } from '../src/cli.ts';
import type { ModelPort } from '../src/model.ts';

function deps(overrides: Partial<CliDeps> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const created: string[] = [];
  const written: string[] = [];
  const value: CliDeps = {
    env: {},
    fileExists: (path) => path.endsWith('suite.json'),
    readText: () => '{}',
    homeDir: '/nonexistent-home',
    out: (text) => out.push(text),
    err: (text) => err.push(text),
    createModel: async (region): Promise<ModelPort> => {
      created.push(region);
      throw new Error('must not be called in this test');
    },
    writeResult: (name) => {
      written.push(name);
      return name;
    },
    ...overrides,
  };
  return { value, out, err, created, written };
}

describe('the eval CLI', () => {
  it('exits 2 without AWS credentials and calls nothing', async () => {
    const context = deps();
    const code = await main(['--suite', 'manifest-discrepancy'], context.value);
    expect(code).toBe(2);
    expect(context.created).toEqual([]);
    expect(context.written).toEqual([]);
    expect(context.err.join('\n')).toMatch(/No AWS credentials found.*called nothing/);
  });

  it('refuses a model the stage does not pin, before looking for credentials', async () => {
    const context = deps({ env: { AWS_ACCESS_KEY_ID: 'example', AWS_SECRET_ACCESS_KEY: 'example' } });
    const code = await main(
      ['--suite', 'manifest-discrepancy', '--model', 'some-other-model'],
      context.value,
    );
    expect(code).toBe(2);
    expect(context.created).toEqual([]);
    expect(context.err.join('\n')).toMatch(/not pinned for this role/);
  });

  it('refuses bad arguments with the usage', async () => {
    for (const argv of [
      [],
      ['--suite', 'manifest-discrepancy', '--agent', 'judge'],
      ['--suite', 'x', '--repeat', '0'],
    ]) {
      const context = deps();
      expect(await main(argv, context.value)).toBe(2);
      expect(context.err.join('\n')).toMatch(/usage:/);
    }
  });

  it('reports credentials that do not resolve as not run', async () => {
    const context = deps({
      env: { AWS_PROFILE: 'missing' },
      fileExists: (path) => path.endsWith('suite.json') || path.endsWith('.aws/config'),
    });
    expect(await main(['--suite', 'manifest-discrepancy', '--agent', 'extractor'], context.value)).toBe(2);
    expect(context.created).toHaveLength(1);
    expect(context.err.join('\n')).toMatch(/could not be resolved/);
  });

  it('picks the primary, the fallback, or a pinned id, and nothing else', () => {
    const binding = { modelId: 'model-a', fallbackModelId: 'model-b' };
    expect(selectModel(binding, undefined)).toBe('model-a');
    expect(selectModel(binding, 'fallback')).toBe('model-b');
    expect(selectModel(binding, 'model-b')).toBe('model-b');
    expect(() => selectModel(binding, 'model-c')).toThrow(/not pinned/);
  });
});
