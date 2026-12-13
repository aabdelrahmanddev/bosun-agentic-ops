import { S3Client } from '@aws-sdk/client-s3';
import { SFNClient } from '@aws-sdk/client-sfn';
import { contextDocumentPrefix, isPlatformError, type RunStatus, type TenantId } from '@bosun/contracts';
import { describeError, main, step } from '../../../scripts/lib/common.ts';
import { SCRIPT_TENANT } from '../lib/args.ts';
import { resolveDemoEnvironment } from '../lib/aws.ts';
import { documentKey, liveUploadFile, loadTenantDocuments, removeDocument } from '../lib/documents.ts';
import { stopRunningExecutions } from '../lib/executions.ts';
import type { PlatformClient } from '../lib/platform.ts';
import { CUSTOM_POLICY_SENTENCE, feeLimitVariants, SCRIPT_ENVIRONMENT } from '../lib/script.ts';
import { DEMO_USERS, type DemoUserKey } from '../lib/users.ts';
import { createSandboxAdmin, signedInClients } from '../stages/context.ts';

/**
 * `npm run reset -w @bosun/demo` (`make demo-reset`): puts a stage back where `demo seed` left it, for the
 * next rehearsal. Idempotent; prints what it changed. It never touches the audit records: they are under
 * Object Lock in compliance mode and stay until their retention ends, as they must.
 */

const UNFINISHED: readonly RunStatus[] = ['queued', 'running', 'parked'];

/** The owner of each demo tenant: who may cancel its runs. */
function owners(): { tenant: TenantId; key: DemoUserKey }[] {
  const seen = new Set<string>();
  const result: { tenant: TenantId; key: DemoUserKey }[] = [];
  for (const user of DEMO_USERS) {
    if (!user.key.endsWith('-owner') || seen.has(user.tenant)) continue;
    seen.add(user.tenant);
    result.push({ tenant: user.tenant, key: user.key });
  }
  return result;
}

async function cancelUnfinishedRuns(client: PlatformClient, signal: AbortSignal): Promise<string[]> {
  const cancelled: string[] = [];
  for (const status of UNFINISHED) {
    const { runs } = await client.call('listRuns', { query: { status, limit: 200 } }, { signal });
    for (const run of runs) {
      try {
        await client.call(
          'cancelRun',
          { params: { runId: run.runId }, body: { reason: 'demo reset' } },
          { signal },
        );
        cancelled.push(`${run.runId} (${run.workflow}, was ${status})`);
      } catch (error) {
        // A run that finished between the list and the cancel is what the reset wants anyway.
        if (!isPlatformError(error, 'conflict')) throw error;
      }
    }
  }
  return cancelled;
}

main(async () => {
  const environment = await resolveDemoEnvironment();
  const { target, addresses } = environment;
  const signal = AbortSignal.timeout(15 * 60_000);
  console.log(`Resetting the demo on ${target.stage}.`);
  const { as } = signedInClients(environment);
  const problems: string[] = [];

  step('Runs of the demo tenants');
  for (const { tenant, key } of owners()) {
    try {
      const cancelled = await cancelUnfinishedRuns(as(key), signal);
      console.log(
        `  ${tenant}: ${cancelled.length === 0 ? 'no unfinished run' : `cancelled ${cancelled.join(', ')}`}`,
      );
    } catch (error) {
      problems.push(`${tenant} runs: ${describeError(error)}`);
      console.log(`  ${tenant}: could not list or cancel runs: ${describeError(error)}`);
    }
  }
  // What the platform could not cancel (a run interrupted before it was registered) is stopped at the source.
  const sfn = new SFNClient(environment.config('pool'));
  for (const { tenant } of owners()) {
    const stopped = await stopRunningExecutions(sfn, target.stage, tenant, 'demo reset');
    console.log(
      `  ${tenant} executions: ${stopped.length === 0 ? 'none running' : `stopped ${stopped.join(', ')}`}`,
    );
  }

  step(`Policy variant of ${SCRIPT_TENANT}`);
  try {
    const owner = as('hanse-owner');
    const variants = feeLimitVariants();
    const offered = await owner.call('listPolicyVariants', {}, { signal });
    const current = offered.selections.find((selection) => selection.tool === variants.tool);
    if (current === undefined || current.variantId === variants.defaultVariant) {
      console.log(`  ${variants.tool}: already the pack default (${variants.defaultVariant})`);
    } else {
      const report = await owner.call(
        'getVariantReport',
        { params: { variantId: variants.defaultVariant } },
        { signal },
      );
      await owner.call(
        'selectPolicyVariant',
        {
          body: {
            tool: variants.tool,
            variantId: variants.defaultVariant,
            reportShownRef: report.verification.reportRef ?? report.variant.verificationReportRef,
          },
        },
        { signal, idempotent: true },
      );
      console.log(
        `  ${variants.tool}: ${current.variantId} -> ${variants.defaultVariant} (the pack default)`,
      );
    }
  } catch (error) {
    problems.push(`variant: ${describeError(error)}`);
    console.log(`  could not reset the variant: ${describeError(error)}`);
  }

  step(`Custom rule of ${SCRIPT_TENANT}`);
  try {
    const owner = as('hanse-owner');
    const { policies } = await owner.call('listPolicies', { query: { kind: 'custom' } }, { signal });
    // Only the copies the script drafted, matched by the sentence the tenant typed; any other custom policy is
    // someone's real decision and stays as it is. There is no route that retires a policy, so the copies stay
    // listed, log-only: each rehearsal's stage 6 drafts and enforces a fresh one.
    const enforcing = policies.filter(
      (policy) =>
        policy.provenance.sentence === CUSTOM_POLICY_SENTENCE &&
        policy.activations.some((a) => a.environment === SCRIPT_ENVIRONMENT && a.mode === 'ENFORCE'),
    );
    for (const policy of enforcing) {
      await owner.call(
        'setPolicyActivation',
        {
          params: { policyId: policy.policyId },
          body: { environment: SCRIPT_ENVIRONMENT, mode: 'LOG_ONLY' },
        },
        { signal, idempotent: true, timeoutMs: 120_000 },
      );
    }
    console.log(
      enforcing.length === 0
        ? '  no rehearsal copy enforces on test'
        : `  back to log-only on test: ${enforcing.map((policy) => policy.policyId).join(', ')}`,
    );
  } catch (error) {
    problems.push(`custom rule: ${describeError(error)}`);
    console.log(`  could not reset the custom rule: ${describeError(error)}`);
  }

  step('The live-uploaded document');
  const documents = await loadTenantDocuments(SCRIPT_TENANT);
  const file = liveUploadFile(documents);
  const prefix = contextDocumentPrefix(SCRIPT_TENANT, SCRIPT_ENVIRONMENT);
  const removed = await removeDocument(
    new S3Client(environment.config('pool')),
    addresses.dataBucket,
    documentKey(SCRIPT_TENANT, SCRIPT_ENVIRONMENT, file),
    prefix,
  );
  console.log(
    `  ${file.documentId}: ${removed ? 'removed (a delete marker; locked versions expire with their retention)' : 'not present'}`,
  );

  step('Ontology proposals');
  try {
    const { elements } = await as('hanse-expert').call(
      'listOntologyElements',
      { query: { layer: 'extension', state: 'proposed' } },
      { signal },
    );
    // The API has no route that deletes a proposal; rejecting one would record a decision nobody made.
    console.log(
      `  ${elements.length} proposed element(s) left from earlier drafts; the API has no delete route, so they stay. Stage 2 reviews only the elements its own draft returns.`,
    );
  } catch (error) {
    problems.push(`ontology: ${describeError(error)}`);
    console.log(`  could not list proposals: ${describeError(error)}`);
  }

  step('Sandbox TMS');
  // Last, so compensations of cancelled runs cannot land after it.
  const sandbox = await createSandboxAdmin(environment, SCRIPT_TENANT);
  const reset = await sandbox.reset(signal);
  const armed = (await sandbox.faults(signal)).filter((fault) => fault.armed);
  console.log(
    `  dataset ${reset.dataset} reset: ${reset.shipments} shipments, ${reset.charges} charges; ${armed.length === 0 ? 'no fault armed' : `STILL ARMED: ${armed.map((f) => f.operation).join(', ')}`}`,
  );
  if (armed.length > 0) problems.push('a fault is still armed after the reset');

  console.log('\nThe audit records were not touched (Object Lock, compliance mode).');
  if (problems.length > 0) {
    console.log(`Reset finished with ${problems.length} problem(s):`);
    for (const problem of problems) console.log(`  - ${problem}`);
    return 1;
  }
  console.log('Reset complete.');
  return 0;
});
