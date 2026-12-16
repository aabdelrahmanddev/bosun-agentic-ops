import { type CompileIssue, isPlatformError, type Step, type WorkflowDraft } from '@bosun/contracts';
import { describeError } from '../../../scripts/lib/common.ts';
import { audience, fail, field, line, ok, section, warn } from '../lib/print.ts';
import { loadReferenceWorkflow } from '../lib/reference-workflow.ts';
import { presenterEdit, WORKFLOW_DESCRIPTION, WORKFLOW_NAME } from '../lib/script.ts';
import type { DemoContext, StageResult } from './context.ts';
import { findWorkflow } from './helpers.ts';

const DRAFT_TIMEOUT_MS = 4 * 60_000;
/** Promotion deploys the state machine version and the agent runtime version; it takes longer than a call. */
const PROMOTE_TIMEOUT_MS = 5 * 60_000;

function describeStep(step: Step): string {
  const when = step.when === undefined ? '' : ` when ${JSON.stringify(step.when)}`;
  const each = step.foreach === undefined ? '' : ' for each item';
  switch (step.kind) {
    case 'agent':
      return `${step.id}: agent ${step.agent}${each}${when}`;
    case 'tool': {
      const onDeny = step.onDeny === undefined ? '' : `, on deny: ${step.onDeny.action}`;
      return `${step.id}: tool ${step.tool}${each}${when}${onDeny}`;
    }
    case 'rule':
      return `${step.id}: rule ${step.rules.join(', ')}, ports ${step.ports.join('/')}${when}`;
    case 'approval':
      return `${step.id}: approval by ${step.approval.role}, expires ${step.approval.expires}${when}`;
  }
}

function printIssues(issues: readonly CompileIssue[]): void {
  if (issues.length === 0) {
    ok('The validator found no issue.');
    return;
  }
  for (const issue of issues) {
    const mark = issue.severity === 'error' ? 'error' : 'warning';
    line(`${mark} ${issue.code} at ${issue.path.join('.') || '(spec)'}: ${issue.message}`);
  }
}

const hasErrors = (issues: readonly CompileIssue[]) => issues.some((issue) => issue.severity === 'error');

interface Saved {
  readonly version: number;
  readonly bundleHash: string | undefined;
  readonly compiled: boolean;
}

/** Saves the draft as the next version with the presenter's edit, and compiles it. */
async function saveAndCompile(context: DemoContext, draft: WorkflowDraft): Promise<Saved> {
  const owner = context.as('hanse-owner');
  const { signal } = context;
  const existing = await findWorkflow(owner, signal);
  const next = (existing?.workflow.latestVersion ?? 0) + 1;
  const edited = presenterEdit(draft, next);

  section('The author edits the draft');
  audience('Ben shortens the approval expiry from 24 to 4 hours and adds escalation to finance.');
  line(
    edited.changedSteps.length === 0
      ? 'Every approval already expires after 4 hours and escalates to finance.'
      : `Changed: ${edited.changedSteps.join(', ')}`,
  );
  const saved = await owner.call('createWorkflow', { body: edited.draft }, { signal });
  field('Saved', `${saved.version.ref}, stage ${saved.version.stage}, spec ${saved.version.specHash}`);
  printIssues(saved.issues);

  section('Compile');
  const compiled = await owner.call(
    'compileWorkflowVersion',
    { params: { name: WORKFLOW_NAME, version: saved.version.version }, body: {} },
    // Compiling is deterministic and leaves the same bundle each time, so a lost answer may be asked again.
    { signal, idempotent: true, timeoutMs: 120_000 },
  );
  printIssues(compiled.issues);
  if (compiled.ok) ok(`Compiled: bundle ${compiled.bundleHash ?? '(no hash reported)'}`);
  return { version: saved.version.version, bundleHash: compiled.bundleHash, compiled: compiled.ok };
}

export async function workflowStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const notes: string[] = [];

  section('Draft from the task description');
  audience('Ben types the task in plain language; a typed Workflow Spec appears.');
  line(`"${WORKFLOW_DESCRIPTION}"`);
  let fallbackReason: string | undefined;
  let draft: WorkflowDraft | undefined;
  try {
    const drafted = await owner.call(
      'draftWorkflow',
      { body: { description: WORKFLOW_DESCRIPTION } },
      { signal, timeoutMs: DRAFT_TIMEOUT_MS },
    );
    context.evidence.addUnreported('stage 4: workflow drafting (the API does not report the model id)');
    for (const step of drafted.draft.spec.steps) line(`- ${describeStep(step)}`);
    field(
      'Agents',
      drafted.draft.spec.agents.map((agent) => `${agent.name} (${agent.modelRole})`).join(', '),
    );
    printIssues(drafted.issues);
    if (hasErrors(drafted.issues)) {
      fallbackReason = `the live draft has ${drafted.issues.filter((issue) => issue.severity === 'error').length} validation errors`;
    } else {
      draft = drafted.draft;
    }
  } catch (error) {
    if (!isPlatformError(error)) throw error;
    fallbackReason = `the draft call failed (${describeError(error)})`;
  }

  let saved: Saved | undefined;
  if (draft !== undefined) {
    saved = await saveAndCompile(context, draft);
    if (!saved.compiled) fallbackReason = `the live draft did not compile (version ${saved.version})`;
  }
  const referenceFallback = fallbackReason !== undefined;
  if (fallbackReason !== undefined) {
    section('FALLBACK: the reference workflow');
    warn(`Said plainly: ${fallbackReason}.`);
    warn(
      'The demo continues with the reviewed reference spec workflows/manifest-discrepancy/workflow.v1.json.',
    );
    warn(
      'It is validated, compiled and run by the platform like any draft; every model call of the run stays live.',
    );
    notes.push(`reference fallback: ${fallbackReason}`);
    saved = await saveAndCompile(context, await loadReferenceWorkflow());
  }
  if (saved === undefined || !saved.compiled) {
    fail('No version compiled; the live run cannot start.');
    return { outcome: 'failed', notes: [...notes, 'no version compiled'] };
  }

  section('Promote to test');
  audience('Ben promotes the version from draft to test.');
  const { version } = await owner.call(
    'promoteWorkflowVersion',
    { params: { name: WORKFLOW_NAME, version: saved.version }, body: { to: 'test' } },
    { signal, timeoutMs: PROMOTE_TIMEOUT_MS },
  );
  field('Version', `${version.ref}, now in ${version.stage}`);
  field('Bundle', version.bundleHash);
  field('State machine version', version.stateMachineVersionArn);
  field('Ontology', version.ontologyVersion);

  context.state.workflowVersion = version.version;
  context.state.referenceFallback = referenceFallback;
  if (version.bundleHash !== undefined) context.state.bundleHash = version.bundleHash;
  context.evidence.update({
    workflow: {
      name: WORKFLOW_NAME,
      version: version.version,
      ...(version.bundleHash === undefined ? {} : { bundleHash: version.bundleHash }),
      referenceFallback,
    },
  });
  notes.push(`${version.ref} promoted to test`);
  return { outcome: referenceFallback ? 'degraded' : 'passed', notes };
}
