import { allRoutes } from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { errorCode, ok, request } from './support/api.ts';
import { createHarness, type Harness, manifestWorkflowDraft } from './support/harness.ts';
import { connectSlack, WORKFLOW } from './support/scenario.ts';

let h: Harness;

beforeAll(async () => {
  h = await createHarness();
  await ok(h, 'erik', 'publishOntologyVersion');
  await connectSlack(h, 'test');
}, 120_000);

afterAll(async () => {
  await h.close();
});

const version = (number: number) => ({ name: WORKFLOW, version: number });

async function saveVersion(): Promise<number> {
  const saved = allRoutes.createWorkflow.response.parse(
    await ok(h, 'ben', 'createWorkflow', { body: manifestWorkflowDraft('hf-ontology@11') }),
  );
  return saved.version.version;
}

async function compile(number: number): Promise<string> {
  const compiled = allRoutes.compileWorkflowVersion.response.parse(
    await ok(h, 'ben', 'compileWorkflowVersion', { params: version(number) }),
  );
  if (compiled.bundleHash === undefined) throw new Error(JSON.stringify(compiled.issues));
  return compiled.bundleHash;
}

describe('compilation', () => {
  it('gives the same bundle hash for the same input, and a signed manifest', async () => {
    const first = await saveVersion();
    const hash = await compile(first);
    expect(await compile(first)).toBe(hash);
    const bundle = allRoutes.getBundle.response.parse(
      await ok(h, 'dev', 'getBundle', { params: version(first) }),
    );
    expect(bundle.bundle.signature?.keyId).toBe('manifest-key');
    // The model ids come from the configuration, not from the spec.
    expect(bundle.bundle.manifest.modelIds).toEqual(
      expect.arrayContaining(['test.extract-model', 'test.agent-model']),
    );
  });

  it('reports a spec error without storing a bundle', async () => {
    const draft = manifestWorkflowDraft('hf-ontology@99');
    const saved = allRoutes.createWorkflow.response.parse(
      await ok(h, 'ben', 'createWorkflow', { body: draft }),
    );
    expect(saved.issues.some((issue) => issue.code === 'ontology_unknown')).toBe(true);
    const compiled = allRoutes.compileWorkflowVersion.response.parse(
      await ok(h, 'ben', 'compileWorkflowVersion', { params: version(saved.version.version) }),
    );
    expect(compiled.ok).toBe(false);
    expect(compiled.bundleHash).toBeUndefined();
    expect(
      (await request(h, 'dev', 'getBundle', { params: version(saved.version.version) })).statusCode,
    ).toBe(404);
  });
});

describe('promotion gates', () => {
  it('refuses a version that is not compiled', async () => {
    const number = await saveVersion();
    const response = await request(h, 'ben', 'promoteWorkflowVersion', {
      params: version(number),
      body: { to: 'test' },
    });
    expect(response.statusCode).toBe(409);
    expect(response.body).toContain('compile');
  });

  it('refuses to skip test', async () => {
    const number = await saveVersion();
    await compile(number);
    const response = await request(h, 'anna', 'promoteWorkflowVersion', {
      params: version(number),
      body: { to: 'prod' },
    });
    expect(response.statusCode).toBe(409);
  });

  it('refuses prod without the ontology in prod, a tool, a passed evaluation, or by the author', async () => {
    const number = await saveVersion();
    await compile(number);
    await ok(h, 'ben', 'promoteWorkflowVersion', { params: version(number), body: { to: 'test' } });
    const withoutGraph = await request(h, 'anna', 'promoteWorkflowVersion', {
      params: version(number),
      body: { to: 'prod' },
    });
    expect(withoutGraph.statusCode).toBe(409);
    expect(withoutGraph.body).toContain('prod graph');
    await ok(h, 'erik', 'promoteOntologyVersion', { params: { version: 11 } });

    // Slack is connected in test only: the prod gateway lacks the tool.
    const withoutTool = await request(h, 'anna', 'promoteWorkflowVersion', {
      params: version(number),
      body: { to: 'prod' },
    });
    expect(withoutTool.statusCode).toBe(409);
    expect(withoutTool.body).toContain('slack___postMessage');
    const deployed = h.ports.stateMachines.deployed.length;
    await connectSlack(h, 'prod');
    expect(h.ports.stateMachines.deployed).toHaveLength(deployed);

    h.ports.evaluations.pass = false;
    await ok(h, 'ben', 'startEvaluation', { params: version(number) });
    const failed = await request(h, 'anna', 'promoteWorkflowVersion', {
      params: version(number),
      body: { to: 'prod' },
    });
    expect(failed.statusCode).toBe(409);
    expect(failed.body).toContain('evaluation');

    h.ports.evaluations.pass = true;
    h.clock.advance(60_000);
    await ok(h, 'ben', 'startEvaluation', { params: version(number) });
    const byAuthor = await request(h, 'ben', 'promoteWorkflowVersion', {
      params: version(number),
      body: { to: 'prod' },
    });
    expect(byAuthor.statusCode).toBe(403);
    expect(errorCode(byAuthor)).toBe('forbidden');

    const promoted = allRoutes.promoteWorkflowVersion.response.parse(
      await ok(h, 'anna', 'promoteWorkflowVersion', { params: version(number), body: { to: 'prod' } }),
    );
    expect(promoted.version.stage).toBe('prod');
    const machine = h.ports.stateMachines.deployed.at(-1);
    expect(machine?.environment).toBe('prod');
    // The deployer substituted the placeholders: no `${...}` is left in the definition it deployed.
    expect(JSON.stringify(machine?.definition)).not.toMatch(/\$\{[A-Za-z]+\}/);
  });
});

describe('rollback', () => {
  it('moves prod back to the version live before, and refuses when there is none', async () => {
    const workflow = allRoutes.getWorkflow.response.parse(
      await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
    );
    const live = workflow.workflow.live.prod;
    expect(live).toBeDefined();
    const none = await request(h, 'anna', 'rollbackWorkflow', {
      params: { name: WORKFLOW },
      body: { environment: 'prod' },
    });
    expect(none.statusCode).toBe(409);

    const next = await saveVersion();
    await compile(next);
    await ok(h, 'ben', 'startEvaluation', { params: version(next) });
    await ok(h, 'ben', 'promoteWorkflowVersion', { params: version(next), body: { to: 'test' } });
    await ok(h, 'anna', 'promoteWorkflowVersion', { params: version(next), body: { to: 'prod' } });
    const rolled = allRoutes.rollbackWorkflow.response.parse(
      await ok(h, 'anna', 'rollbackWorkflow', { params: { name: WORKFLOW }, body: { environment: 'prod' } }),
    );
    expect(rolled.workflow.live.prod).toBe(live);
  });
});
