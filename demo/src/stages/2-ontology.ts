import type { OntologyElement } from '@bosun/contracts';
import { audience, clip, fail, field, line, ok, section, warn } from '../lib/print.ts';
import { addOncePerContainer, feeRuleOf, LIVE_DOCUMENT_ID, SCRIPT_ENVIRONMENT } from '../lib/script.ts';
import type { DemoContext, StageResult } from './context.ts';
import { displayNames } from './helpers.ts';

/** Drafting reads the document and calls the model; the platform's own deadline is longer than a normal call. */
const DRAFT_TIMEOUT_MS = 4 * 60_000;

function describeElement(element: OntologyElement): string {
  const detail =
    element.kind === 'rule'
      ? `rule on ${element.appliesTo.join(', ')}: "${element.statement}"`
      : element.kind === 'relationship'
        ? `relationship ${element.from} -> ${element.to}`
        : 'entity';
  return `${element.iri} (${element.label}), ${detail}`;
}

export async function ontologyStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const expert = context.as('hanse-expert');
  const notes: string[] = [];

  section('Draft an increment from the new document');
  audience(
    "The accelerator drafts an increment to Hanse's layer from the new document. Each element links to the sentence it came from.",
  );
  const started = Date.now();
  const { elements } = await expert.call(
    'draftOntologyIncrement',
    { body: { environment: SCRIPT_ENVIRONMENT, document: LIVE_DOCUMENT_ID } },
    { signal, timeoutMs: DRAFT_TIMEOUT_MS },
  );
  context.evidence.addUnreported(
    'stage 2: ontology increment drafting (the API does not report the model id)',
  );
  field('Drafted in', `${Math.round((Date.now() - started) / 1000)} s`);
  if (elements.length === 0) {
    fail('The draft proposed no element.');
    return { outcome: 'failed', notes: ['the ontology draft proposed no element'] };
  }
  for (const element of elements) {
    line(`- ${describeElement(element)}`);
    line(`    from ${element.provenance.document}: "${clip(element.provenance.sentence, 220)}"`);
  }
  notes.push(`${elements.length} elements drafted from ${LIVE_DOCUMENT_ID}`);

  section('Review: the expert edits the fee rule and approves');
  const rule = feeRuleOf(elements);
  if (rule === undefined) {
    warn('The draft has no rule on the re-weigh fee; the other elements are reviewed as drafted.');
  }
  for (const element of elements) {
    if (element.review.state !== 'proposed') continue;
    const isRule = rule !== undefined && element.iri === rule.iri;
    const edit = isRule ? addOncePerContainer(rule.statement) : undefined;
    if (edit !== undefined) {
      audience(`Erik changes the rule to "${edit.statement}" and approves.`);
      if (!edit.changed)
        line('The draft already says "once per container per shipment"; it is approved as drafted.');
    }
    const { element: reviewed } = await expert.call(
      'reviewOntologyElement',
      {
        body:
          edit?.changed === true
            ? { iri: element.iri, verdict: 'approve', edit: { statement: edit.statement } }
            : { iri: element.iri, verdict: 'approve' },
      },
      { signal },
    );
    ok(
      `${reviewed.iri}: ${reviewed.review.state}${reviewed.review.edited === true ? ', edited by the reviewer' : ''}`,
    );
  }

  section('Publish the version to the test graph');
  audience(
    'The approved increment becomes the next version and is uploaded to the test Agent Context. Prod is not touched.',
  );
  const { version } = await expert.call(
    'publishOntologyVersion',
    { body: {} },
    { signal, timeoutMs: 120_000 },
  );
  const names = await displayNames(context, [version.approvedBy]);
  field('Version', `${version.ref} (core ${version.coreVersion}), ${version.elementCount} elements`);
  field('Turtle hash', version.turtleHash);
  field('Approved by', names.get(version.approvedBy) ?? version.approvedBy);
  field('Uploaded to test', version.uploadedAt.test);
  field('Uploaded to prod', version.uploadedAt.prod ?? 'no (promotion is shown, not pressed)');
  context.state.ontologyVersion = version.version;
  notes.push(`published ${version.ref}`);

  const degraded = rule === undefined || version.uploadedAt.test === undefined;
  if (version.uploadedAt.test === undefined)
    warn('The platform has not reported the upload to the test graph.');
  return { outcome: degraded ? 'degraded' : 'passed', notes };
}
