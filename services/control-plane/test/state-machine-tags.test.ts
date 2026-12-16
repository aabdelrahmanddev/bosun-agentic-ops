import {
  CreateStateMachineCommand,
  DescribeStateMachineCommand,
  ListTagsForResourceCommand,
  SFNClient,
  StateMachineDoesNotExist,
  UpdateStateMachineCommand,
} from '@aws-sdk/client-sfn';
import {
  allRoutes,
  isPlatformError,
  Sha256HexSchema,
  TAG_KEYS,
  TenantIdSchema,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { PoolSessions } from '../src/adapters/aws/sessions.ts';
import { StepFunctionsAdmin } from '../src/adapters/aws/sfn.ts';
import { errorCode, ok, request } from './support/api.ts';
import { createHarness, type Harness, manifestWorkflowDraft } from './support/harness.ts';
import { connectSlack, WORKFLOW } from './support/scenario.ts';

/**
 * Defence in depth on state machine updates: the deployer finds a workflow's machine by name, and the executor
 * takes a run's tenant from the machine's tags, so a machine whose tags name another tenant environment is never
 * updated.
 */

const TARGET = { region: 'eu-central-1', stage: 'dev' as const, poolAccountId: '222222222222' };
const REQUEST = {
  tenantId: TenantIdSchema.parse('hanse'),
  environment: 'test' as const,
  workflow: WorkflowNameSchema.parse(WORKFLOW),
  definition: { StartAt: 'Done', States: { Done: { Type: 'Succeed' } } },
  bundleHash: Sha256HexSchema.parse('d'.repeat(64)),
  description: `${WORKFLOW}@1`,
};

/** The adapter over a client that answers from a script; nothing leaves the process. */
function adminWith(tags: { key: string; value: string }[] | 'missing') {
  const client = new SFNClient({
    region: TARGET.region,
    credentials: { accessKeyId: 'test', secretAccessKey: 'test' },
  });
  const sent: unknown[] = [];
  vi.spyOn(client, 'send').mockImplementation((async (command: unknown) => {
    sent.push(command);
    if (command instanceof DescribeStateMachineCommand) {
      if (tags === 'missing') throw new StateMachineDoesNotExist({ message: 'none', $metadata: {} });
      return { stateMachineArn: command.input.stateMachineArn };
    }
    if (command instanceof ListTagsForResourceCommand) return { tags: tags === 'missing' ? [] : tags };
    if (command instanceof UpdateStateMachineCommand) return { stateMachineVersionArn: 'arn:updated:2' };
    if (command instanceof CreateStateMachineCommand) return { stateMachineVersionArn: 'arn:created:1' };
    throw new Error('unexpected command');
  }) as never);
  return { admin: new StepFunctionsAdmin(TARGET, new PoolSessions(TARGET), client), sent };
}

const own = [
  { key: TAG_KEYS.tenant, value: 'hanse' },
  { key: TAG_KEYS.environment, value: 'test' },
];

describe('StepFunctionsAdmin.deploy', () => {
  it('updates a machine tagged for the same tenant environment', async () => {
    const { admin, sent } = adminWith(own);
    const deployed = await admin.deploy(REQUEST);
    expect(deployed.versionArn).toBe('arn:updated:2');
    expect(sent.some((command) => command instanceof UpdateStateMachineCommand)).toBe(true);
  });

  it.each([
    ['another tenant', [{ key: TAG_KEYS.tenant, value: 'northwind' }, own[1]]],
    ['another environment', [own[0], { key: TAG_KEYS.environment, value: 'prod' }]],
    ['no tenant tag', [own[1]]],
    ['no tags at all', []],
  ])('refuses a machine with %s and leaves it unchanged', async (_case, tags) => {
    const { admin, sent } = adminWith(tags.filter((tag) => tag !== undefined));
    const error = await admin.deploy(REQUEST).then(
      () => undefined,
      (thrown: unknown) => thrown,
    );
    expect(isPlatformError(error) && error.code).toBe('isolation_violation');
    // The message names neither the other tenant nor its environment.
    expect(String((error as Error).message)).not.toContain('northwind');
    expect(sent.some((command) => command instanceof UpdateStateMachineCommand)).toBe(false);
  });

  it('creates a missing machine with its tenant and environment tags', async () => {
    const { admin, sent } = adminWith('missing');
    expect((await admin.deploy(REQUEST)).versionArn).toBe('arn:created:1');
    const create = sent.find((command) => command instanceof CreateStateMachineCommand);
    expect(create instanceof CreateStateMachineCommand && create.input.tags).toEqual(
      expect.arrayContaining(own),
    );
  });
});

describe('a refused state machine update during a promotion', () => {
  let h: Harness;

  beforeAll(async () => {
    h = await createHarness();
    await ok(h, 'erik', 'publishOntologyVersion');
    await connectSlack(h, 'test');
  }, 120_000);

  afterAll(async () => {
    await h.close();
  });

  it('fails closed, moves nothing and is audited', async () => {
    await ok(h, 'ben', 'createWorkflow', { body: manifestWorkflowDraft('hf-ontology@11') });
    allRoutes.compileWorkflowVersion.response.parse(
      await ok(h, 'ben', 'compileWorkflowVersion', { params: { name: WORKFLOW, version: 1 } }),
    );
    const records = h.ports.objects.records.length;
    h.ports.stateMachines.refuseNext = true;
    const response = await request(h, 'ben', 'promoteWorkflowVersion', {
      params: { name: WORKFLOW, version: 1 },
      body: { to: 'test' },
    });
    expect(response.statusCode).toBe(403);
    expect(errorCode(response)).toBe('isolation_violation');
    const workflow = allRoutes.getWorkflow.response.parse(
      await ok(h, 'dev', 'getWorkflow', { params: { name: WORKFLOW } }),
    );
    expect(workflow.workflow.live.test).toBeUndefined();
    expect(h.ports.objects.records).toHaveLength(records);
    const audit = await h.db.tenant(TenantIdSchema.parse('hanse'), (sql) =>
      sql.many(
        z.object({ actor: z.string(), subject: z.string(), details: z.record(z.string(), z.unknown()) }),
        `SELECT actor, subject, details FROM audit_log WHERE action = 'workflow.promotion_refused'`,
      ),
    );
    expect(audit).toEqual([
      {
        actor: 'sub-ben',
        subject: `${WORKFLOW}@1`,
        details: expect.objectContaining({ environment: 'test', code: 'isolation_violation' }),
      },
    ]);
  });
});
