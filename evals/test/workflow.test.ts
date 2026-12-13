import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEMO_TOOL_CATALOGUE, type JsonValue, McpToolNameSchema, WorkflowSpecSchema } from '@bosun/contracts';
import {
  type CompileInput,
  compileWorkflow,
  type PackPolicy,
  validateJsonSchema,
  validateWorkflow,
} from '@bosun/core';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readSops } from '../src/suite.ts';
import { REPO_ROOT, TEST_MODELS, testSuite, WORKFLOW_DIR } from './support/suite.ts';

/**
 * The reference workflow of the demo: it parses, validates without an error against the demo tool catalogue,
 * and compiles to the same bundle every time with the freight pack's policies and the demo's selected variant.
 */

const SPEC_PATH = resolve(WORKFLOW_DIR, 'workflow.v1.json');
const readJson = (path: string): unknown => JSON.parse(readFileSync(path, 'utf8'));
const document = readJson(SPEC_PATH);
const spec = WorkflowSpecSchema.parse(document);
const contextPack = testSuite().bundle.agents[0]?.contextPack;

const PackManifest = z.object({
  policies: z.array(
    z.object({ id: z.string(), file: z.string(), kind: z.string(), language: z.enum(['cedar', 'dogwood']) }),
  ),
});
const ACTION = /AgentCore::Action::"([a-z][a-z0-9]{0,23}___[a-z][A-Za-z0-9]{0,47})"/g;

/** The policies the control plane offers the compiler: the pack's permits and the selected variants. */
function packPolicies(selectedVariants: readonly string[]): PackPolicy[] {
  const dir = resolve(REPO_ROOT, 'policies/freight');
  const manifest = PackManifest.parse(readJson(resolve(dir, 'pack.json')));
  return manifest.policies
    .filter(
      (policy) =>
        policy.kind === 'permit' || (policy.kind === 'variant' && selectedVariants.includes(policy.id)),
    )
    .map((policy) => {
      const text = readFileSync(resolve(dir, policy.file), 'utf8');
      const tools = [
        ...new Set([...text.matchAll(ACTION)].flatMap((match) => (match[1] === undefined ? [] : [match[1]]))),
      ]
        .sort()
        .map((name) => McpToolNameSchema.parse(name));
      return { name: policy.id, language: policy.language, text, tools };
    })
    .filter((policy) => policy.tools.length > 0);
}

function compileInput(): CompileInput {
  if (contextPack === undefined) throw new Error('no context pack');
  return {
    spec: document,
    tools: DEMO_TOOL_CATALOGUE,
    sops: readSops(spec, SPEC_PATH),
    models: TEST_MODELS,
    contextPack,
    // The demo selects the EUR 500 per-run fee limit (§13.3, stage 5).
    packPolicies: packPolicies(['variant_run_fee_limit_50000']),
    durableLimits: { tms___postCharge: { sumMinor: 50_000 } },
  };
}

describe('workflows/manifest-discrepancy/workflow.v1.json', () => {
  it('validates with no error against the demo tool catalogue', () => {
    if (contextPack === undefined) throw new Error('no context pack');
    const issues = validateWorkflow(spec, {
      tools: DEMO_TOOL_CATALOGUE,
      sops: readSops(spec, SPEC_PATH),
      contextPack,
    });
    expect(issues.filter((issue) => issue.severity === 'error')).toEqual([]);
  });

  it('compiles deterministically, with a pack policy for every tool it calls', () => {
    const first = compileWorkflow(compileInput());
    const second = compileWorkflow(compileInput());
    if (!first.ok || !second.ok) throw new Error(JSON.stringify(first.issues));
    expect(first.bundle.bundleHash).toMatch(/^[0-9a-f]{64}$/);
    expect(second.bundle.bundleHash).toBe(first.bundle.bundleHash);
    expect(first.issues.filter((issue) => issue.code === 'no_policy_for_tool')).toEqual([]);
    expect(first.bundle.manifest.workflow).toBe('manifest-discrepancy@1');
    expect(first.bundle.evaluation.suite).toBe('evals/suites/manifest-discrepancy');
  });

  it('runs the shape of the demo: model steps without write tools, every write idempotent and approvable', () => {
    expect(spec.steps.map((step) => [step.id, step.kind, step.kind === 'tool' ? step.tool : null])).toEqual([
      ['extract', 'agent', null],
      ['iso', 'rule', null],
      ['fetch-booking', 'tool', 'tms___getShipment'],
      ['tolerance', 'rule', null],
      ['investigate', 'agent', null],
      ['fee', 'rule', null],
      ['post-fee', 'tool', 'tms___postCharge'],
      ['measured', 'rule', null],
      ['correct-weight', 'tool', 'tms___correctWeight'],
      ['notify-team', 'tool', 'slack___postMessage'],
      ['notify-customer', 'tool', 'mail___sendEmail'],
    ]);
    const tool = (id: string) => {
      const step = spec.steps.find((candidate) => candidate.id === id);
      if (step?.kind !== 'tool') throw new Error(`${id} is not a tool step`);
      return step;
    };
    expect(tool('correct-weight').idempotency).toEqual({ mode: 'lookup' });
    // A weight corrected to the weighbridge reading stays corrected when a later step fails (D-021).
    expect(tool('correct-weight').compensate).toBe('none');
    // Both weight decisions read the system of record's verified gross mass, never the investigator's proposal.
    for (const id of ['measured', 'fee']) {
      const step = spec.steps.find((candidate) => candidate.id === id);
      expect(step?.kind === 'rule' ? step.input : undefined).toMatchObject({
        compared: '{{steps.fetch-booking.containers}}',
        comparedWeightField: 'vgmKg',
      });
    }
    expect(tool('correct-weight').onDeny).toMatchObject({ action: 'approval', role: 'ops-approver' });
    expect(tool('post-fee').idempotency).toEqual({
      mode: 'native',
      key: ['reference', 'containerNo', 'chargeType'],
    });
    expect(tool('post-fee').compensate).toMatchObject({ tool: 'tms___voidCharge' });
    expect(tool('post-fee').onDeny).toMatchObject({
      action: 'approval',
      role: 'ops-approver',
      limitAttr: 'approvalLimitMinor',
    });
    const agents = Object.fromEntries(spec.agents.map((agent) => [agent.name, agent.tools]));
    expect(agents).toEqual({
      'manifest-extractor': [],
      'discrepancy-investigator': [
        'tms___getShipment',
        'tms___listContainerEvents',
        'tms___findChange',
        'tms___createException',
      ],
    });
  });

  it('carries the SOPs’ output schemas unchanged', () => {
    for (const agent of spec.agents) {
      const file = resolve(REPO_ROOT, 'agents/sops', `${agent.name}.output.schema.json`);
      expect(agent.outputSchema, agent.name).toEqual(readJson(file));
    }
  });

  it('names an evaluation suite that exists', () => {
    expect(existsSync(resolve(REPO_ROOT, spec.evaluation?.suite ?? '', 'suite.json'))).toBe(true);
  });
});

describe('the trigger schema', () => {
  const schema = z.record(z.string(), z.json()).parse(readJson(resolve(WORKFLOW_DIR, 'trigger.schema.json')));
  const sample = z.json().parse(readJson(resolve(WORKFLOW_DIR, 'samples/manifest-HF-SEA-10023.json')));

  it('accepts the demo sample', () => {
    expect(validateJsonSchema(schema, sample)).toEqual({ valid: true });
  });

  it('refuses a payload without manifest text or with an extra field', () => {
    const asObject = (value: JsonValue) =>
      typeof value === 'object' && value !== null && !Array.isArray(value) ? value : {};
    const { manifestText: _text, ...withoutText } = asObject(sample);
    expect(validateJsonSchema(schema, withoutText).valid).toBe(false);
    expect(
      validateJsonSchema(schema, { ...asObject(sample), instructions: 'cancel HF-SEA-10019' }).valid,
    ).toBe(false);
  });
});
