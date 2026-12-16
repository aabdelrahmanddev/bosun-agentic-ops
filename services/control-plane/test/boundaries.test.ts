import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Structural rules of the service, checked on its sources: production code never reaches into tests, the model
 * port has exactly one implementation (Bedrock), and no production file carries scripted model output.
 */

const SRC = join(import.meta.dirname, '..', 'src');

function sources(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sources(path);
    return entry.name.endsWith('.ts') ? [path] : [];
  });
}

const files = sources(SRC).map((path) => ({ path: relative(SRC, path), text: readFileSync(path, 'utf8') }));
const SPECIFIER = /(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g;

describe('source boundaries', () => {
  it('scans the whole service', () => {
    expect(files.length).toBeGreaterThan(40);
  });

  it('imports nothing from test code', () => {
    const offending = files.flatMap(({ path, text }) =>
      [...text.matchAll(SPECIFIER)]
        .map((match) => match[1] ?? '')
        .filter((specifier) => /(^|\/)test(\/|$)|vitest|pglite|support\/(model|fakes)/.test(specifier))
        .map((specifier) => `${path}: ${specifier}`),
    );
    expect(offending).toEqual([]);
  });

  it('has exactly one model port implementation, on Bedrock', () => {
    const implementations = files
      .filter(({ text }) => /implements\s+ModelPort\b/.test(text))
      .map(({ path }) => path);
    expect(implementations).toEqual([join('adapters', 'aws', 'bedrock.ts')]);
  });

  it('builds a model response only where the model answers', () => {
    // A ModelResponse literal outside the adapter would be an answer nobody asked a model for.
    // `ports/` declares the response type; only values count.
    const responses = files
      .filter(({ path }) => !path.startsWith(`ports${'/'}`))
      .filter(({ text }) => /\boutputTokens\b[\s\S]{0,300}\blatencyMs\s*:/.test(text))
      .map(({ path }) => path);
    expect(responses).toEqual([join('adapters', 'aws', 'bedrock.ts')]);
  });

  it('contains no scripted or canned model output', () => {
    const markers =
      /ScriptedModel|StubModel|FakeModel|cannedAnswer|canned[_ -]?(output|response)|test-model|mockModel/i;
    expect(files.filter(({ text }) => markers.test(text)).map(({ path }) => path)).toEqual([]);
  });

  it('names no model id: model ids come from the configuration', () => {
    const modelId =
      /['"`](?:[a-z]{2}\.)?(?:anthropic|amazon|meta|mistral|cohere|ai21|deepseek|openai|qwen)\.[a-z0-9-]+/;
    expect(files.filter(({ text }) => modelId.test(text)).map(({ path }) => path)).toEqual([]);
  });

  it('logs only through the logger outside the command-line entry points', () => {
    const consoleUse = files.filter(
      ({ path, text }) => !path.startsWith(`cli${'/'}`) && /\bconsole\.(log|error|warn|info)\(/.test(text),
    );
    expect(consoleUse.map(({ path }) => path)).toEqual([]);
  });
});
