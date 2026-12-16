import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

/**
 * The rule that matters most for the demo: every model call goes to a real, named Bedrock model through the
 * deployed platform. The runner holds no model client and no canned model output. This test reads the
 * runner's sources and everything they import from the repository (relative imports, followed), and fails on:
 *
 * - an import of a model runtime client or SDK (Bedrock runtime, Bedrock agent runtime, AgentCore, Anthropic,
 *   OpenAI, SageMaker runtime, LangChain, Strands);
 * - a call of a model API by name (`InvokeModel`, `Converse`);
 * - an import of test code, fixtures or the web app's preview data;
 * - a file in `demo/src` that is not TypeScript, or whose name says fixture, recording or stub.
 */

const DEMO_SRC = fileURLToPath(new URL('../src/', import.meta.url));
const REPO_ROOT = fileURLToPath(new URL('../../', import.meta.url));

const FORBIDDEN_PACKAGES = [
  /^@aws-sdk\/client-bedrock-runtime$/,
  /^@aws-sdk\/client-bedrock-agent-runtime$/,
  /^@aws-sdk\/client-bedrock-agentcore/,
  /^@aws-sdk\/client-sagemaker-runtime$/,
  /^@anthropic-ai\//,
  /^openai$/,
  /^@langchain\//,
  /^langchain$/,
  /^@strands-agents\//,
  /^vitest/,
];
/** Workspace packages the runner may use: the contracts and the pure core (no I/O, no model, by invariant). */
const ALLOWED_WORKSPACE_PACKAGES = new Set(['@bosun/contracts', '@bosun/core']);
const FORBIDDEN_PATH = /(^|\/)(test|tests|__tests__|fixtures?|preview|recordings?|cassettes?)(\/|$)/;
const FORBIDDEN_NAME = /fixture|record(ed|ing)|cassette|snapshot|mock|stub|canned/i;
const MODEL_API = /\b(InvokeModel\w*|Converse(Stream)?Command|InvokeAgent\w*)\b/;

const IMPORT = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*)['"]([^'"]+)['"]/g;

interface Finding {
  readonly file: string;
  readonly problem: string;
}

function specifiers(source: string): string[] {
  return [...source.matchAll(IMPORT)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]));
}

/** Checks one file's text; returns its relative imports, resolved, to be followed. */
function checkSource(file: string, source: string, findings: Finding[]): string[] {
  const where = relative(REPO_ROOT, file);
  const next: string[] = [];
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/(^|[^:])\/\/.*$/gm, '$1');
  if (MODEL_API.test(code)) findings.push({ file: where, problem: 'names a model API' });
  for (const specifier of specifiers(source)) {
    if (specifier.startsWith('.')) {
      const target = resolve(dirname(file), specifier);
      const path = relative(REPO_ROOT, target);
      if (FORBIDDEN_PATH.test(path) || FORBIDDEN_NAME.test(path)) {
        findings.push({ file: where, problem: `imports ${specifier}` });
      }
      next.push(target);
      continue;
    }
    if (specifier.startsWith('node:')) continue;
    if (FORBIDDEN_PACKAGES.some((pattern) => pattern.test(specifier))) {
      findings.push({ file: where, problem: `imports ${specifier}` });
    }
    if (specifier.startsWith('@bosun/') && !ALLOWED_WORKSPACE_PACKAGES.has(specifier)) {
      findings.push({ file: where, problem: `imports the workspace package ${specifier}` });
    }
  }
  return next;
}

function listFiles(directory: string): string[] {
  return readdirSync(directory).flatMap((name) => {
    const path = join(directory, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });
}

/** Scans `demo/src` and the closure of its relative imports. */
function scan(): { findings: Finding[]; scanned: string[] } {
  const findings: Finding[] = [];
  const own = listFiles(DEMO_SRC);
  for (const file of own) {
    const name = relative(DEMO_SRC, file);
    if (extname(file) !== '.ts')
      findings.push({ file: name, problem: 'is not TypeScript (data or recorded output?)' });
    if (FORBIDDEN_NAME.test(name))
      findings.push({ file: name, problem: 'has the name of a fixture or recording' });
  }
  const seen = new Set<string>();
  const queue = own.filter((file) => extname(file) === '.ts');
  while (queue.length > 0) {
    const file = queue.pop();
    if (file === undefined || seen.has(file)) continue;
    seen.add(file);
    if (extname(file) !== '.ts') {
      findings.push({ file: relative(REPO_ROOT, file), problem: 'is imported and is not TypeScript' });
      continue;
    }
    queue.push(...checkSource(file, readFileSync(file, 'utf8'), findings));
  }
  return { findings, scanned: [...seen].map((file) => relative(REPO_ROOT, file)).sort() };
}

describe('the demo runner holds no model client and no canned output', () => {
  const { findings, scanned } = scan();

  it('scans the runner and what it imports from the repository', () => {
    expect(scanned).toContain('demo/src/runner.ts');
    expect(scanned).toContain('demo/src/stages/7-live-run.ts');
    expect(scanned.some((file) => file.startsWith('scripts/lib/'))).toBe(true);
  });

  it('finds no model client, model API, test import or recorded file', () => {
    expect(findings).toEqual([]);
  });

  it('would catch each kind of violation', () => {
    const caught: Finding[] = [];
    const file = join(DEMO_SRC, 'example.ts');
    checkSource(file, "import { BedrockRuntimeClient } from '@aws-sdk/client-bedrock-runtime';", caught);
    checkSource(file, "import Anthropic from '@anthropic-ai/sdk';", caught);
    checkSource(file, "const m = await import('openai');", caught);
    checkSource(file, 'await client.send(new ConverseCommand({ modelId }));', caught);
    checkSource(file, "import { stepStarted } from '../test/support.ts';", caught);
    checkSource(file, "import { run } from '../../web/preview/fixtures/workflow.ts';", caught);
    checkSource(file, "import { reply } from './recorded-answer.ts';", caught);
    checkSource(file, "import { host } from '@bosun/agent-host';", caught);
    expect(caught).toHaveLength(8);
  });
});
