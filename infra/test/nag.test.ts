import { STAGES, TenantIdSchema } from '@bosun/contracts';
import { Validations } from 'aws-cdk-lib';
import { AwsSolutionsChecks } from 'cdk-nag';
import type { IConstruct } from 'constructs';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEPLOY_INPUTS, synthesize, THREE_ACCOUNTS } from './helpers.ts';

/**
 * `npm run synth` runs cdk-nag as a validation plugin and fails on any finding that is not acknowledged.
 * These tests run the same rule pack on the construct tree, so the result is part of `vitest run` too, and
 * they keep the list of acknowledgments honest: one that no longer answers a finding fails the build.
 */

interface Violation {
  readonly ruleName: string;
  readonly severity?: string;
  readonly violatingResources: { readonly constructPath?: string }[];
}

function violationsOf(scope: IConstruct): Violation[] {
  return new AwsSolutionsChecks().validateScope(scope).violations as unknown as Violation[];
}

const describeViolation = (violation: Violation) =>
  `${violation.ruleName} ${JSON.stringify(violation)}`.slice(0, 400);

afterEach(() => {
  vi.restoreAllMocks();
});

describe.each(STAGES)('cdk-nag AwsSolutions on stage %s', (stage) => {
  it('reports no unacknowledged finding with placeholder accounts', () => {
    const { app } = synthesize(stage);
    expect(violationsOf(app).map(describeViolation)).toEqual([]);
  });

  it('reports no unacknowledged finding with three accounts and every optional target', () => {
    const { app } = synthesize(stage, THREE_ACCOUNTS, {
      ...DEPLOY_INPUTS,
      mailFrom: 'notifications@example.com',
      slackTenants: [TenantIdSchema.parse('hanse')],
    });
    expect(violationsOf(app).map(describeViolation)).toEqual([]);
  });
});

describe('acknowledgments', () => {
  it('would be reported if they were missing (the check is live)', () => {
    vi.spyOn(Validations.prototype, 'acknowledge').mockImplementation(() => undefined);
    const { app } = synthesize('dev');
    const rules = new Set(violationsOf(app).map((violation) => violation.ruleName));
    expect(rules.size).toBeGreaterThan(5);
  });

  it('each answer a finding that exists, on the construct that has it, with a reason', () => {
    const recorded: { path: string; id: string; reason: string }[] = [];
    const scopes = new WeakMap<object, IConstruct>();
    const original = Validations.of;
    vi.spyOn(Validations, 'of').mockImplementation((scope: IConstruct) => {
      const validations = original.call(Validations, scope);
      scopes.set(validations, scope);
      return validations;
    });
    vi.spyOn(Validations.prototype, 'acknowledge').mockImplementation(function (
      this: Validations,
      ...acknowledgments: { id: string; reason: string }[]
    ) {
      const scope = scopes.get(this);
      for (const { id, reason } of acknowledgments) {
        // aws-cdk-lib acknowledges a few findings of its own plugins inside its constructs; those are not ours.
        if (id.startsWith('AwsSolutions-')) recorded.push({ path: scope?.node.path ?? '?', id, reason });
      }
    });
    const { app } = synthesize(
      'dev',
      {},
      { mailFrom: 'notifications@example.com', slackTenants: [TenantIdSchema.parse('hanse')] },
    );
    const found = violationsOf(app).flatMap((violation) =>
      violation.violatingResources.map((resource) => ({
        rule: violation.ruleName,
        path: resource.constructPath ?? '',
      })),
    );
    expect(recorded.length).toBeGreaterThan(20);
    expect(found.length).toBeGreaterThan(20);

    const stale = recorded.filter(
      (acknowledgment) =>
        !found.some(
          (finding) =>
            finding.rule.startsWith(acknowledgment.id) &&
            (finding.path === acknowledgment.path || finding.path.startsWith(`${acknowledgment.path}/`)),
        ),
    );
    expect(stale.map((acknowledgment) => `${acknowledgment.id} on ${acknowledgment.path}`)).toEqual([]);

    for (const acknowledgment of recorded) {
      expect(acknowledgment.reason.length, acknowledgment.id).toBeGreaterThan(40);
      // Resource level, never a whole stack.
      expect(acknowledgment.path.split('/').length, acknowledgment.path).toBeGreaterThan(1);
    }
  });
});
