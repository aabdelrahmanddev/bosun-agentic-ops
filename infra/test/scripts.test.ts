import { describe, expect, it } from 'vitest';
import { Arguments, table, UsageError } from '../../scripts/lib/common.ts';
import {
  type AccountRole,
  type Identity,
  loadDeployableStage,
  outputKey,
  roleOfStack,
} from '../../scripts/lib/target.ts';
import { PLACEHOLDER_ACCOUNT, PLACEHOLDER_OWNER_EMAIL } from '../lib/config.ts';
import { stackOrder } from '../lib/names.ts';

/**
 * The decisions of `scripts/deploy.ts` and `scripts/destroy.ts` that can be made without AWS: what they
 * refuse, and which account a stack belongs to.
 */

const identity = (account: string): Identity => ({
  account,
  arn: `arn:aws:sts::${account}:assumed-role/x/y`,
});
const oneAccount = (account: string): Record<AccountRole, Identity> => ({
  cell: identity(account),
  pool: identity(account),
  sandbox: identity(account),
});
const OWNER = { BOSUN_OWNER_EMAIL: 'owner@example.com' };

describe('what the scripts refuse', () => {
  it('accepts the account of the credentials when no account variable is set', () => {
    const loaded = loadDeployableStage('dev', OWNER, oneAccount('111111111111'));
    expect(loaded.synthOnly).toEqual([]);
    expect(loaded.config.accounts).toEqual({
      cell: '111111111111',
      pool: '111111111111',
      sandbox: '111111111111',
    });
  });

  it('refuses the placeholder account', () => {
    const refuse = () =>
      loadDeployableStage(
        'dev',
        { ...OWNER, BOSUN_ACCOUNT_POOL: PLACEHOLDER_ACCOUNT },
        oneAccount('111111111111'),
      );
    expect(refuse).toThrow(UsageError);
    expect(refuse).toThrow(/synthesised and not deployed[\s\S]*BOSUN_ACCOUNT_POOL/);
    expect(() => loadDeployableStage('dev', OWNER, oneAccount(PLACEHOLDER_ACCOUNT))).toThrow(
      /synthesised and not deployed/,
    );
  });

  it('refuses a stage without an owner address, except to destroy it', () => {
    expect(() => loadDeployableStage('demo', {}, oneAccount('111111111111'))).toThrow(/BOSUN_OWNER_EMAIL/);
    const loaded = loadDeployableStage('demo', {}, oneAccount('111111111111'), { ownerEmailOptional: true });
    expect(loaded.config.ownerEmail).toBe(PLACEHOLDER_OWNER_EMAIL);
  });

  it('refuses credentials of another account than the configured one', () => {
    expect(() =>
      loadDeployableStage(
        'demo',
        { ...OWNER, BOSUN_ACCOUNT_POOL: '222222222222' },
        oneAccount('111111111111'),
      ),
    ).toThrow(/pool account of stage demo is 222222222222.*belong to account 111111111111/);
  });

  it('accepts one account per role when each has its own credentials', () => {
    const loaded = loadDeployableStage(
      'demo',
      {
        ...OWNER,
        BOSUN_ACCOUNT_CELL: '111111111111',
        BOSUN_ACCOUNT_POOL: '222222222222',
        BOSUN_ACCOUNT_SANDBOX: '333333333333',
      },
      { cell: identity('111111111111'), pool: identity('222222222222'), sandbox: identity('333333333333') },
    );
    expect(loaded.config.accounts.pool).toBe('222222222222');
  });
});

describe('stacks and accounts', () => {
  it('deploys the budget first and the sandbox before the tenants', () => {
    const order = stackOrder('dev', ['hanse', 'northwind']);
    expect(order[0]).toBe('Bosun-dev-Guardrails');
    expect(order.indexOf('Bosun-dev-Sandbox')).toBeLessThan(order.indexOf('Bosun-dev-Tenant-hanse'));
    expect(order.indexOf('Bosun-dev-Cell')).toBeLessThan(order.indexOf('Bosun-dev-Web'));
  });

  it('knows the account role of every stack', () => {
    const roles = Object.fromEntries(
      stackOrder('demo', ['hanse']).map((stack) => [stack, roleOfStack(stack)]),
    );
    expect(roles).toEqual({
      'Bosun-demo-Guardrails': 'cell',
      'Bosun-demo-Build': 'cell',
      'Bosun-demo-Cell': 'cell',
      'Bosun-demo-Web': 'cell',
      'Bosun-demo-Pool': 'pool',
      'Bosun-demo-Sandbox': 'sandbox',
      'Bosun-demo-Tenant-hanse': 'pool',
    });
  });

  it('maps an output id to its CloudFormation key', () => {
    expect(outputKey('GatewayUrl-test')).toBe('GatewayUrltest');
    expect(outputKey('WebOrigin')).toBe('WebOrigin');
  });
});

describe('command line', () => {
  it('reads flags and options and rejects what it does not know', () => {
    const args = new Arguments(['--stage', 'demo', '--yes', '--from=web']);
    expect(args.option('stage')).toBe('demo');
    expect(args.flag('yes')).toBe(true);
    expect(args.flag('markdown')).toBe(false);
    expect(args.option('from')).toBe('web');
    expect(() => args.done()).not.toThrow();
    expect(() => new Arguments(['--force']).done()).toThrow(UsageError);
    expect(() => new Arguments(['--stage']).option('stage')).toThrow(UsageError);
  });

  it('prints a table in plain text and in Markdown', () => {
    expect(table(['A', 'Bee'], [['1', '2']])).toBe('A  Bee\n-  ---\n1  2');
    expect(table(['A', 'Bee'], [['1', '2']], true)).toBe('| A | Bee |\n| - | --- |\n| 1 | 2   |');
  });
});
