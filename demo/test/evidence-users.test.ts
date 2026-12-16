import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import { EvidenceRecorder, EvidenceSchema, evidenceFileName, fileTimestamp } from '../src/lib/evidence.ts';
import {
  DEMO_USERS,
  generatePassword,
  seedEmailVariable,
  seedSubjectVariable,
  UserCredentialsSchema,
  userSecretName,
} from '../src/lib/users.ts';

const STARTED = new Date('2026-12-13T10:15:02.345Z');
const directories: string[] = [];

function tempDirectory(): URL {
  const path = mkdtempSync(join(tmpdir(), 'bosun-evidence-'));
  directories.push(path);
  return pathToFileURL(`${path}/`);
}

afterEach(() => {
  for (const path of directories.splice(0)) rmSync(path, { recursive: true, force: true });
});

describe('evidence file', () => {
  it('is named <AWS stage>-<UTC timestamp>.json', () => {
    expect(fileTimestamp(STARTED)).toBe('20261213T101502Z');
    expect(evidenceFileName('dev', STARTED)).toBe('dev-20261213T101502Z.json');
  });

  it('is written after each change, in the stated shape', () => {
    const directory = tempDirectory();
    const recorder = new EvidenceRecorder(
      { awsStage: 'dev', tenant: 'hanse', startedAt: STARTED },
      directory,
    );
    recorder.addStage({
      number: 7,
      name: 'Live run',
      budgetSeconds: 480,
      elapsedMs: 401_000,
      withinBudget: true,
      outcome: 'passed',
      notes: ['run run_01JF0000000000000000000000 completed'],
    });
    recorder.addModelIds([
      { modelId: 'model-a', source: 'run-event', where: 'extract', fallback: false },
      { modelId: 'model-a', source: 'run-event', where: 'extract', fallback: false },
    ]);
    recorder.addUnreported('stage 4: workflow drafting');
    recorder.update({
      run: {
        runId: 'run_01JF0000000000000000000000',
        executionName: 'run_01JF0000000000000000000000',
        trigger: 'webhook',
        status: 'completed',
        costMicroUsd: 41_000,
      },
      deniedDecision: {
        tool: 'tms___postCharge',
        stepId: 'post-fee',
        determiningPolicies: ['variant_run_fee_limit_50000'],
        registryPolicyIds: [],
      },
      recoveredFailure: {
        tool: 'tms___correctWeight',
        idempotencyKey: 'run:step:1',
        ledgerStates: ['RESERVED', 'COMMITTED'],
        changeLogEntries: 1,
      },
      outcome: 'completed',
    });
    const path = recorder.path;
    expect(path).toMatch(/dev-20261213T101502Z\.json$/);
    const written = EvidenceSchema.parse(JSON.parse(readFileSync(path ?? '', 'utf8')));
    expect(written.stages).toHaveLength(1);
    expect(written.modelIds).toHaveLength(1);
    expect(written.unreportedModelCalls).toEqual(['stage 4: workflow drafting']);
    expect(written.recoveredFailure?.changeLogEntries).toBe(1);
    expect(written.outcome).toBe('completed');
  });

  it('keeps one entry per stage when a stage is recorded again', () => {
    const recorder = new EvidenceRecorder({ awsStage: 'demo', tenant: 'hanse', startedAt: STARTED }, null);
    const stage = {
      number: 2,
      name: 'Ontology',
      budgetSeconds: 300,
      elapsedMs: 1,
      withinBudget: true,
      outcome: 'failed' as const,
      notes: [],
    };
    recorder.addStage(stage);
    recorder.addStage({ ...stage, outcome: 'passed' });
    expect(recorder.current.stages).toEqual([{ ...stage, outcome: 'passed' }]);
    expect(recorder.path).toBeUndefined();
  });

  it('keeps a model id from the harness’s result file apart from one the platform recorded (D-037)', () => {
    const recorder = new EvidenceRecorder(
      { awsStage: 'demo', tenant: 'hanse', startedAt: STARTED },
      tempDirectory(),
    );
    recorder.addModelIds([
      { modelId: 'model-a', source: 'evaluation', where: 'manifest-discrepancy/inv-01' },
      { modelId: 'model-a', source: 'harness', where: 'manifest-discrepancy/inv-01' },
    ]);
    const written = EvidenceSchema.parse(JSON.parse(readFileSync(recorder.path ?? '', 'utf8')));
    expect(written.modelIds.map((id) => id.source)).toEqual(['evaluation', 'harness']);
  });

  it('refuses a field the shape does not have, before writing', () => {
    const recorder = new EvidenceRecorder(
      { awsStage: 'dev', tenant: 'hanse', startedAt: STARTED },
      tempDirectory(),
    );
    expect(() =>
      recorder.addStage({
        number: 9,
        name: 'No such stage',
        budgetSeconds: 60,
        elapsedMs: 0,
        withinBudget: true,
        outcome: 'passed',
        notes: [],
      }),
    ).toThrow();
  });
});

describe('demo users', () => {
  it('are synthetic, on the reserved .example domain, one owner per tenant', () => {
    for (const user of DEMO_USERS) expect(user.email).toMatch(/\.example$/);
    expect(DEMO_USERS.filter((user) => user.key.endsWith('-owner')).map((user) => user.tenant)).toEqual([
      'hanse',
      'northwind',
    ]);
  });

  it('keep their sign-in material under bosun/<stage>/demo/users/<key>', () => {
    expect(userSecretName('demo', 'hanse-carla')).toBe('bosun/demo/demo/users/hanse-carla');
  });

  it('pass their subject and e-mail to the registry seed in named variables', () => {
    expect(seedSubjectVariable('hanse-carla')).toBe('BOSUN_SEED_USER_HANSE_CARLA_SUB');
    expect(seedEmailVariable('northwind-owner')).toBe('BOSUN_SEED_USER_NORTHWIND_OWNER_EMAIL');
  });

  it('get passwords that meet the pool policy, from a random source', () => {
    const passwords = new Set<string>();
    for (let index = 0; index < 200; index += 1) {
      const password = generatePassword();
      expect(password).toHaveLength(32);
      expect(password).toMatch(/[a-z]/);
      expect(password).toMatch(/[A-Z]/);
      expect(password).toMatch(/[0-9]/);
      expect(password).toMatch(/[^A-Za-z0-9]/);
      expect(password).not.toMatch(/["'\\\s]/);
      passwords.add(password);
    }
    expect(passwords.size).toBe(200);
    expect(() => generatePassword(8)).toThrow();
  });

  it('store a base32 TOTP secret, never anything else', () => {
    const credentials = {
      username: 'carla@hanse-freight.example',
      password: generatePassword(),
      totpSecret: 'JBSWY3DPEHPK3PXP',
    };
    expect(UserCredentialsSchema.parse(credentials)).toEqual(credentials);
    expect(() => UserCredentialsSchema.parse({ ...credentials, totpSecret: '123456' })).toThrow();
    expect(() => UserCredentialsSchema.parse({ ...credentials, extra: 1 })).toThrow();
  });
});
