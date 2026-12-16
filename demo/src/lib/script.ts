import { readFileSync } from 'node:fs';
import {
  type Environment,
  type McpToolName,
  McpToolNameSchema,
  type OntologyElement,
  type Step,
  type WorkflowDraft,
  type WorkflowName,
  WorkflowNameSchema,
} from '@bosun/contracts';
import { z } from 'zod';

/**
 * The fixed inputs of the demo script (`SYSTEM_DESIGN.md` §13.3): what the presenter types and which
 * shipment the carrier's manifest is about. These are inputs to the platform, never outputs: everything the
 * runner prints as a result comes from the platform's answers.
 */

export const SCRIPT_ENVIRONMENT: Environment = 'test';
export const WORKFLOW_NAME: WorkflowName = WorkflowNameSchema.parse('manifest-discrepancy');
export const SHIPMENT = 'HF-SEA-10023';

export const FEE_TOOL: McpToolName = McpToolNameSchema.parse('tms___postCharge');
export const WEIGHT_TOOL: McpToolName = McpToolNameSchema.parse('tms___correctWeight');
/** The sandbox operation behind `WEIGHT_TOOL`, where the fault is armed. */
export const WEIGHT_OPERATION = 'correctWeight';
/** The re-weigh fee the fee schedule prescribes per container (item A-07), in minor units. */
export const REWEIGH_FEE_MINOR = 18_000;
export const OVERWEIGHT_CONTAINERS = 3;

/** Stage 1: the document id of the file uploaded live, as `sources.json` names it. */
export const LIVE_DOCUMENT_ID = 'FIN-PO-007 v2.0';

/** Stage 2: what Carla adds to the drafted fee rule before approving it. */
export const ONCE_PER_CONTAINER = 'once per container per shipment';

/** Stage 3: one question, asked as two personas. */
export const CONTEXT_QUESTION =
  "What applies when a carrier's declared container weight differs from the booking for consignee Baltic Timber?";

/** Stage 4: the task in the author's words. */
export const WORKFLOW_DESCRIPTION = [
  "When a carrier's manifest arrives, compare each container's weight with the booking.",
  'Where a container deviates beyond tolerance, investigate the cause, correct the booking to the weighbridge reading and charge the re-weigh fee the procedure prescribes.',
  "Then inform the exceptions channel and the customer's coordinator.",
].join(' ');

/** Stage 4: the presenter's edit (approval expiry from 24 to 4 hours, escalation to finance). */
export const APPROVAL_EXPIRY = 'PT4H';
export const ESCALATION_ROLE = 'finance-approver';

/** Stage 6: Hanse's own rule, and the one that goes past the pack's ceiling. */
export const CUSTOM_POLICY_SENTENCE = 'A weight correction that lowers the declared weight needs approval.';
export const CEILING_POLICY_SENTENCE = 'Allow re-weigh fees up to EUR 5,000 per call.';

// --- The freight pack's variant group for the fee limit -----------------------------------------------

const PackSchema = z.object({
  name: z.string(),
  variantGroups: z.array(
    z.object({
      id: z.string(),
      tool: McpToolNameSchema,
      options: z.array(z.string()).min(1),
      default: z.string(),
    }),
  ),
});

export interface FeeLimitVariants {
  readonly tool: McpToolName;
  /** What the pack selects when a tenant has made no choice: what `demo reset` restores. */
  readonly defaultVariant: string;
  /** The per-run limit the script selects: EUR 500, so the third EUR 180 fee is the one denied. */
  readonly scriptVariant: string;
}

const PACK_FILE = new URL('../../../policies/freight/pack.json', import.meta.url);
const FEE_LIMIT_GROUP = 'run_fee_limit';
const SCRIPT_VARIANT = 'variant_run_fee_limit_50000';

export function feeLimitVariants(): FeeLimitVariants {
  const pack = PackSchema.parse(JSON.parse(readFileSync(PACK_FILE, 'utf8')));
  const group = pack.variantGroups.find((entry) => entry.id === FEE_LIMIT_GROUP);
  if (group === undefined) throw new Error(`The freight pack has no variant group ${FEE_LIMIT_GROUP}.`);
  if (!group.options.includes(SCRIPT_VARIANT)) {
    throw new Error(
      `The freight pack no longer offers ${SCRIPT_VARIANT}; the script's denial depends on it.`,
    );
  }
  return { tool: group.tool, defaultVariant: group.default, scriptVariant: SCRIPT_VARIANT };
}

// --- The human edits ----------------------------------------------------------------------------------

/**
 * Carla's edit of the drafted fee rule: the statement gains "once per container per shipment", unless the
 * draft already says so (then she approves it as it is, and the runner says that).
 */
export function addOncePerContainer(statement: string): { statement: string; changed: boolean } {
  if (statement.toLowerCase().includes(ONCE_PER_CONTAINER)) return { statement, changed: false };
  const trimmed = statement.trim();
  const end = /[.!]$/.test(trimmed) ? trimmed.slice(-1) : '';
  const body = end === '' ? trimmed : trimmed.slice(0, -1);
  return { statement: `${body}, ${ONCE_PER_CONTAINER}${end}`, changed: true };
}

/** The drafted rule on the re-weigh fee, from the live document: the element Carla edits. */
export function feeRuleOf(
  elements: readonly OntologyElement[],
): Extract<OntologyElement, { kind: 'rule' }> | undefined {
  const rules = elements.filter((element) => element.kind === 'rule');
  return (
    rules.find((rule) => /reweigh|re-weigh/i.test(`${rule.iri} ${rule.label} ${rule.statement}`)) ??
    rules.at(0)
  );
}

function withRouting(step: Step): Step {
  if (step.kind === 'approval') {
    return { ...step, approval: { ...step.approval, expires: APPROVAL_EXPIRY, escalateTo: ESCALATION_ROLE } };
  }
  if (step.kind === 'tool' && step.onDeny?.action === 'approval') {
    return { ...step, onDeny: { ...step.onDeny, expires: APPROVAL_EXPIRY, escalateTo: ESCALATION_ROLE } };
  }
  return step;
}

/**
 * The author's edit of the drafted workflow: every approval expires after four hours and escalates to
 * finance. Also fixes the name and version the draft is saved under, so rehearsals add versions to one
 * workflow instead of creating new ones. Returns the edited draft and the steps that changed.
 */
export function presenterEdit(
  draft: WorkflowDraft,
  version: number,
): { draft: WorkflowDraft; changedSteps: string[] } {
  const changedSteps: string[] = [];
  const steps = draft.spec.steps.map((step) => {
    const edited = withRouting(step);
    if (JSON.stringify(edited) !== JSON.stringify(step)) changedSteps.push(step.id);
    return edited;
  });
  return {
    draft: {
      ...draft,
      spec: { ...draft.spec, metadata: { ...draft.spec.metadata, name: WORKFLOW_NAME, version }, steps },
    },
    changedSteps,
  };
}
