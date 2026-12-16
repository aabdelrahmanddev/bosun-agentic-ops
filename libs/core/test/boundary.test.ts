import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import * as core from '../src/index.ts';

/**
 * `@bosun/core` is the part of the platform without I/O. These tests read its source to hold that line: a
 * module that reads the clock, the environment, the file system or the network would make every decision in
 * the services that use it untestable without those, and a second way to reach a tenant system.
 */

const SRC = join(import.meta.dirname, '..', 'src');
const sources = readdirSync(SRC, { recursive: true, encoding: 'utf8' })
  .filter((name) => name.endsWith('.ts'))
  .map((name) => ({ name, text: readFileSync(join(SRC, name), 'utf8') }));

/** The code of a file without its comments, so that a sentence about `Date.now` is not a finding. */
function code(text: string): string {
  return text.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
}

function importsOf(text: string): string[] {
  return [...code(text).matchAll(/(?:from|import)\s*\(?\s*['"]([^'"]+)['"]/g)].flatMap((match) =>
    match[1] === undefined ? [] : [match[1]],
  );
}

describe('the source of @bosun/core', () => {
  it('is found', () => {
    expect(sources.length).toBeGreaterThan(20);
    expect(sources.map((source) => source.name)).toContain('index.ts');
  });

  it('imports only the contracts, zod, its own modules and the hashing of node:crypto', () => {
    for (const { name, text } of sources) {
      for (const specifier of importsOf(text)) {
        const allowed =
          specifier === '@bosun/contracts' ||
          specifier === 'zod' ||
          specifier === 'node:crypto' ||
          /^\.\/[a-z0-9-]+\.ts$/.test(specifier);
        expect(allowed, `${name} imports ${specifier}`).toBe(true);
      }
    }
  });

  it('takes from node:crypto nothing but hashing: no random source and no key', () => {
    for (const { name, text } of sources) {
      for (const match of code(text).matchAll(/import\s*(?:type\s*)?\{([^}]*)\}\s*from\s*'node:crypto'/g)) {
        const names = (match[1] ?? '')
          .split(',')
          .map((part) => part.trim())
          .filter((part) => part !== '');
        expect(names, name).toEqual(['createHash']);
      }
    }
  });

  it.each([
    ['the wall clock', /\bDate\.now\s*\(|\bnew Date\s*\(\s*\)|\bperformance\.now\s*\(/],
    ['a random source', /\bMath\.random\s*\(|\brandomUUID\b|\brandomBytes\b|\bgetRandomValues\b/],
    ['the environment or the process', /\bprocess\s*\.|\bprocess\s*\[/],
    ['a timer', /\bsetTimeout\s*\(|\bsetInterval\s*\(|\bsetImmediate\s*\(/],
    ['the network', /\bfetch\s*\(|\bXMLHttpRequest\b|\bWebSocket\b/],
    ['code built from text', /\beval\s*\(|\bnew Function\s*\(/],
    ['the console', /\bconsole\s*\./],
    ['a silenced type', /\bas any\b|:\s*any\b|<any>|@ts-ignore|@ts-expect-error|@ts-nocheck/],
    ['an unfinished note', /\bTODO\b|\bFIXME\b|\bXXX\b/],
  ])('never uses %s', (what, pattern) => {
    for (const { name, text } of sources) {
      const body = what === 'an unfinished note' ? text : code(text);
      const found = body.split('\n').find((line) => pattern.test(line));
      expect(found, `${name}: ${found ?? ''}`).toBeUndefined();
    }
  });

  it('names no model: model ids come from the stage config through the compile input', () => {
    const modelId =
      /\b(?:anthropic|amazon|meta|mistral|cohere|ai21|openai)\.[a-z0-9-]+|\bclaude-[a-z0-9-]+|\bnova-(?:micro|lite|pro|premier)\b|\bgpt-[0-9]/i;
    for (const { name, text } of sources) {
      const found = text.split('\n').find((line) => modelId.test(line));
      expect(found, `${name}: ${found ?? ''}`).toBeUndefined();
    }
  });
});

describe('the exports of @bosun/core', () => {
  const names = Object.keys(core);

  it('include every module of the package', () => {
    for (const expected of [
      'resolveTemplate',
      'validateWorkflow',
      'compileWorkflow',
      'buildStateMachine',
      'substituteAslPlaceholders',
      'checkBundleIntegrity',
      'evaluateRuleStep',
      'FREIGHT_RULES',
      'iso6346CheckDigit',
      'actionHash',
      'deriveIdempotencyKey',
      'applyIdempotencyKey',
      'beginCall',
      'completeCall',
      'resolveReconcile',
      'checkAndReserveLimit',
      'settleLimit',
      'buildDenialApprovalRequest',
      'checkApproverEligibility',
      'mintApprovalToken',
      'verifyApprovalToken',
      'signRunContext',
      'verifyRunContext',
      'authorizeCall',
      'retryWithBackoff',
      'withTimeout',
      'priceModelCall',
      'aggregateCost',
      'checkBudget',
      'appendRecord',
      'verifyChain',
      'createRunEventBuilder',
      'foldRunEvents',
      'filterAllowedTools',
      'checkAfterToolResult',
      'validateAgentOutput',
      'validateJsonSchema',
      'toStepError',
    ]) {
      expect(names, expected).toContain(expected);
    }
  });

  it('include no in-memory store, fake or model stub: those live under test/ only', () => {
    const suspicious = names.filter((name) => /memory|fake|stub|mock|inmemory|demo/i.test(name));
    expect(suspicious).toEqual([]);
    for (const { name } of sources) expect(name).not.toMatch(/memory|fake|stub|mock/i);
  });
});
