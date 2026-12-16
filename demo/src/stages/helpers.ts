import { isPlatformError, type UserId } from '@bosun/contracts';
import type { ApiResponse, PlatformClient } from '../lib/platform.ts';
import { audience, field, line, section } from '../lib/print.ts';
import { sleep } from '../lib/retry.ts';
import { FEE_TOOL, feeLimitVariants, WORKFLOW_NAME } from '../lib/script.ts';
import type { DemoContext } from './context.ts';

/** Shared look-ups of the stages. Each reads the platform, so a stage can start the demo half-way. */

export type WorkflowWithVersions = ApiResponse<'getWorkflow'>;

/** The demo workflow with its versions, or undefined before stage 4 has ever saved it. */
export async function findWorkflow(
  client: PlatformClient,
  signal: AbortSignal,
): Promise<WorkflowWithVersions | undefined> {
  try {
    return await client.call('getWorkflow', { params: { name: WORKFLOW_NAME } }, { signal });
  } catch (error) {
    if (isPlatformError(error, 'not_found')) return undefined;
    throw error;
  }
}

/** The version of the demo workflow live in test: the one stage 4 promoted, or the platform's answer. */
export async function versionInTest(context: DemoContext): Promise<number> {
  if (context.state.workflowVersion !== undefined) return context.state.workflowVersion;
  const found = await findWorkflow(context.as('hanse-owner'), context.signal);
  const live = found?.workflow.live.test;
  if (live === undefined) {
    throw new Error(`No version of ${WORKFLOW_NAME} is live in test. Run the demo from stage 4 first.`);
  }
  context.state.workflowVersion = live;
  return live;
}

/** Display names for user ids, as the platform resolves them; an unknown id is shown as it is. */
export async function displayNames(
  context: DemoContext,
  ids: readonly UserId[],
): Promise<Map<string, string>> {
  const unique = [...new Set(ids)];
  const names = new Map<string, string>();
  if (unique.length === 0) return names;
  const { users } = await context
    .as('hanse-owner')
    .call('resolveUsers', { query: { ids: unique.join(',') } }, { signal: context.signal });
  for (const user of users) names.set(user.userId, user.displayName);
  return names;
}

/**
 * Polls until `done` holds or the time is up; returns the last value either way, so the caller can say what
 * it saw instead of failing silently.
 */
export async function pollUntil<Value>(
  read: () => Promise<Value>,
  done: (value: Value) => boolean,
  options: { readonly everyMs: number; readonly forMs: number; readonly signal: AbortSignal },
): Promise<{ value: Value; done: boolean }> {
  const until = Date.now() + options.forMs;
  let value = await read();
  while (!done(value) && Date.now() < until) {
    await sleep(options.everyMs, options.signal);
    value = await read();
  }
  return { value, done: done(value) };
}

/**
 * Makes sure the workflow version live in test carries the fee limit the tenant selected. The compiler writes
 * the selected variants' per-run limits into the bundle as durable limits (`durableLimitsFromVariants`), and a
 * promoted version cannot be compiled again with other inputs; the platform asks for a new version. The script
 * selects the variant in stage 6, after stage 4 promoted the workflow, so here the same spec is saved as the
 * next version, compiled and promoted. Deterministic: no model call. Says what it does, and why, on screen.
 */
export async function releaseWithSelectedLimit(context: DemoContext): Promise<number> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const version = await versionInTest(context);
  const variants = feeLimitVariants();
  const [{ bundle }, offered] = await Promise.all([
    owner.call('getBundle', { params: { name: WORKFLOW_NAME, version } }, { signal }),
    owner.call('listPolicyVariants', {}, { signal }),
  ]);
  const selectedId =
    offered.selections.find((selection) => selection.tool === variants.tool)?.variantId ??
    variants.defaultVariant;
  const expected = offered.variants.find((variant) => variant.variantId === selectedId)?.parameters
    .perRunMinor;
  const carried = bundle.toolBindings
    .filter((binding) => binding.tools.includes(FEE_TOOL))
    .map((binding) => binding.limits[FEE_TOOL]?.sumMinor);
  if (typeof expected !== 'number' || carried.length === 0 || carried.every((limit) => limit === expected)) {
    return version;
  }

  section('The selection reaches the workflow: a new version');
  audience(
    'The fee limit is compiled into the release, so the new choice ships as a new version of the same spec.',
  );
  line(
    `Version ${version} carries a per-run fee limit of ${carried.map((limit) => limit ?? 'none').join(', ')}; ${selectedId} sets ${expected}.`,
  );
  const { draft } = await owner.call(
    'getWorkflowVersion',
    { params: { name: WORKFLOW_NAME, version } },
    { signal },
  );
  const saved = await owner.call('createWorkflow', { body: draft }, { signal });
  const next = saved.version.version;
  const compiled = await owner.call(
    'compileWorkflowVersion',
    { params: { name: WORKFLOW_NAME, version: next }, body: {} },
    { signal, idempotent: true, timeoutMs: 120_000 },
  );
  if (!compiled.ok) {
    throw new Error(
      `Version ${next} (the same spec as ${version}) did not compile: ${compiled.issues.map((issue) => issue.code).join(', ')}`,
    );
  }
  const promoted = await owner.call(
    'promoteWorkflowVersion',
    { params: { name: WORKFLOW_NAME, version: next }, body: { to: 'test' } },
    { signal, timeoutMs: 5 * 60_000 },
  );
  field(
    'Now live in test',
    `${promoted.version.ref}, bundle ${promoted.version.bundleHash ?? '(not reported)'}`,
  );
  context.state.workflowVersion = next;
  if (promoted.version.bundleHash !== undefined) context.state.bundleHash = promoted.version.bundleHash;
  context.evidence.update({
    workflow: {
      name: WORKFLOW_NAME,
      version: next,
      ...(promoted.version.bundleHash === undefined ? {} : { bundleHash: promoted.version.bundleHash }),
      referenceFallback:
        context.state.referenceFallback ?? context.evidence.current.workflow?.referenceFallback ?? false,
    },
  });
  return next;
}
