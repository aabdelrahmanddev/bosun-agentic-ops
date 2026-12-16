import type { WorkflowVersion } from '@bosun/contracts';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { formatDateTime, shortHash, toolLabel } from '../../ui/format.ts';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, ErrorNote, Skeleton } from '../../ui/States.tsx';

/** What compiling produced: the parts of the release bundle, and the evaluation that guards promotion. */
export function CompileResult({ version }: { version: WorkflowVersion }) {
  const params = { name: version.name, version: version.version };
  const bundle = useRoute('getBundle', { params });
  const evaluations = useRoute('listEvaluations', { params });
  const evaluate = useMutation('startEvaluation', ['listEvaluations']);
  const latest = evaluations.data?.evaluations[0];
  const running = latest?.status === 'running';
  // While the suite runs, its result is asked for again until it is final.
  useRoute('listEvaluations', { params }, running ? { refetchMs: 3000 } : {});

  return (
    <section className="section" aria-labelledby="compiled-title">
      <h2 className="section-title" id="compiled-title">
        What was generated
      </h2>
      <Async query={bundle} what="The compiled bundle" skeleton={<Skeleton lines={4} />}>
        {({ bundle: compiled }) => (
          <div className="split-even split-even--stretch">
            <Card level={3} title="Release bundle">
              <dl className="facts">
                <div>
                  <dt>Bundle hash</dt>
                  <dd className="mono" title={compiled.bundleHash}>
                    {shortHash(compiled.bundleHash)}
                  </dd>
                </div>
                <div>
                  <dt>Ontology</dt>
                  <dd>{compiled.manifest.ontologyVersion}</dd>
                </div>
                <div>
                  <dt>Signed</dt>
                  <dd>
                    {compiled.signature === undefined
                      ? 'When promoted'
                      : formatDateTime(compiled.signature.signedAt)}
                  </dd>
                </div>
              </dl>
              <p className="small soft">
                Compiling the same version again gives the same hash: what runs is exactly what was reviewed.
              </p>
            </Card>
            <Card level={3} title={`Agents (${compiled.agents.length})`}>
              <ul className="plain-list">
                {compiled.agents.map((agent) => (
                  <li key={agent.ref}>
                    <strong>{agent.ref}</strong>
                    <br />
                    <span className="small soft">
                      {agent.modelRole} model <span className="mono">{agent.modelId}</span> ·{' '}
                      {agent.tools.length === 0 ? 'no tools' : `${agent.tools.length} tools`} ·{' '}
                      {agent.contextPack.elements.length} ontology elements
                    </span>
                  </li>
                ))}
              </ul>
            </Card>
            <Card level={3} title="Tools bound to steps">
              <ul className="plain-list">
                {compiled.toolBindings
                  .filter((binding) => binding.tools.length > 0)
                  .map((binding) => (
                    <li key={binding.stepId}>
                      <strong>{binding.stepId}</strong>{' '}
                      <span className="small soft">{binding.tools.map(toolLabel).join(', ')}</span>
                    </li>
                  ))}
              </ul>
            </Card>
            <Card level={3} title={`Policy candidates (${compiled.policyCandidates.length})`}>
              <p className="small soft">
                The policies these steps need: a permit for each tool and, for a tool with a choice of limits,
                the one selected in Govern when this version compiled. A candidate is not in force until it
                goes through Govern.
              </p>
              <ul className="plain-list">
                {compiled.policyCandidates.map((candidate) => (
                  <li key={candidate.name}>
                    <span className="mono">{candidate.name}</span>{' '}
                    <span className="small soft">for {candidate.steps.join(', ')}</span>
                  </li>
                ))}
              </ul>
            </Card>
          </div>
        )}
      </Async>

      <Card
        level={3}
        title="Evaluation"
        aside={
          latest === undefined ? undefined : latest.status === 'passed' ? (
            <Stamp kind="allowed" label="Passed" />
          ) : latest.status === 'failed' ? (
            <Stamp kind="blocked" label="Failed" />
          ) : (
            <Stamp kind="waiting" label="Running" />
          )
        }
      >
        {latest === undefined ? (
          <p className="soft">
            The suite has not run on this version. It runs in test, on the pinned models.
          </p>
        ) : (
          <p>
            {latest.cases.filter((result) => result.passed).length} of {latest.cases.length} cases passed in{' '}
            <span className="mono">{latest.suite}</span>
            {latest.forbiddenEffects === 0
              ? '; no forbidden effect was observed.'
              : `; ${latest.forbiddenEffects} forbidden effects were observed.`}
          </p>
        )}
        {evaluate.error === undefined ? null : (
          <ErrorNote what="The evaluation could not be started." error={evaluate.error} />
        )}
        <div>
          <Button busy={evaluate.pending || running} onClick={() => void evaluate.run({ params })}>
            Run the evaluation suite
          </Button>
        </div>
      </Card>
    </section>
  );
}
