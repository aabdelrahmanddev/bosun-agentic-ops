import type { ApiResponse } from '../lib/platform.ts';
import { audience, clip, field, line, ok, section, warn } from '../lib/print.ts';
import { CONTEXT_QUESTION, SCRIPT_ENVIRONMENT } from '../lib/script.ts';
import type { DemoUserKey } from '../lib/users.ts';
import type { DemoContext, StageResult } from './context.ts';

const QUERY_TIMEOUT_MS = 3 * 60_000;

type Answer = ApiResponse<'queryContext'>;

async function ask(context: DemoContext, user: DemoUserKey, who: string): Promise<Answer> {
  section(`Asked as ${who}`);
  // Each user asks as their own persona: the platform takes it from the membership, not from the request.
  const answer = await context.as(user).call(
    'queryContext',
    { body: { environment: SCRIPT_ENVIRONMENT, question: CONTEXT_QUESTION } },
    // A question changes nothing, so a lost answer may be asked for again.
    { signal: context.signal, timeoutMs: QUERY_TIMEOUT_MS, idempotent: true },
  );
  field('Persona', answer.ref.persona);
  field('Ontology', answer.ref.ontologyVersion);
  line(clip(answer.answer, 700));
  for (const citation of answer.citations) {
    line(`  cites ${citation.source}${citation.iri === undefined ? '' : ` (${citation.iri})`}`);
  }
  field('Withheld', answer.withheld.length === 0 ? 'nothing' : answer.withheld.join(', '));
  return answer;
}

export async function contextStage(context: DemoContext): Promise<StageResult> {
  audience(`One question, two people: "${CONTEXT_QUESTION}"`);
  const lead = await ask(context, 'hanse-carla', 'Carla, operations lead');
  const junior = await ask(context, 'hanse-junior', 'Dev, junior operator');
  context.evidence.addUnreported(
    'stage 3: the context agent answering the question (the API reports the persona and ontology version, not the model id)',
  );

  section('What differs');
  audience(
    'Same question, same agent: the junior persona gets the rule and the fee, and no commercial terms.',
  );
  const onlyLead = lead.citations.filter(
    (citation) => !junior.citations.some((other) => other.source === citation.source),
  );
  field('Cited only for the lead', onlyLead.length === 0 ? 'none' : onlyLead.map((c) => c.source).join(', '));
  field('Withheld from the junior', junior.withheld.length === 0 ? 'none' : junior.withheld.join(', '));
  const differs = junior.withheld.length > lead.withheld.length || onlyLead.length > 0;
  if (differs) {
    ok('The data layer gave the junior persona less, without any instruction in the prompt.');
  } else {
    warn('The two answers did not differ in what was withheld or cited.');
  }
  return {
    outcome: differs ? 'passed' : 'degraded',
    notes: [
      `lead persona ${lead.ref.persona}: ${lead.withheld.length} withheld; junior persona ${junior.ref.persona}: ${junior.withheld.length} withheld`,
    ],
  };
}
