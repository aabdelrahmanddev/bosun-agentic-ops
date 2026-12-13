import type { BoundedCheck, CustomPolicyPipeline, McpToolName, ToolDescriptor } from '@bosun/contracts';
import { type FormEvent, useEffect, useState } from 'react';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { Button } from '../../ui/Button.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { Checkbox, TextArea } from '../../ui/Field.tsx';
import { toolLabel } from '../../ui/format.ts';
import { LogEntry, LogLine, type LogTone } from '../../ui/LogLine.tsx';
import { ASSURANCE_MEANING, AssuranceStamp, Stamp } from '../../ui/Stamp.tsx';
import { ErrorNote } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { REPLAY_SOURCE_WORDS, replaySource } from './plain.ts';

const CHECK_WORDS = {
  never_errors: 'It can never fail to evaluate',
  within_ceiling: "It stays inside the pack's ceiling",
  has_property: 'It has the property you stated',
  changes_set: 'It changes what is allowed',
} as const;

const FINDING_WORDS = {
  schema: 'Does not match the tool',
  overly_permissive: 'Allows more than intended',
  overly_restrictive: 'Blocks more than intended',
  ineffective: 'Changes nothing',
} as const;

/** While the checks are still running, the pipeline is asked for again this often. */
const PIPELINE_REFRESH_MS = 1500;

const BOUNDED_WORDS = {
  within_ceiling: "It stays inside the pack's ceiling",
  has_property: 'It has the property you stated',
} as const;

const LANE_WORDS: Record<string, string> = {
  agent: 'an agent',
  step: 'a deterministic step',
  approved: 'a step with a person’s approval',
  none: 'a caller outside every lane',
};

function describeCall(input: Record<string, unknown>): string {
  return Object.entries(input)
    .map(([name, value]) => `${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`)
    .join(', ');
}

function Holds({ holds }: { holds: boolean }) {
  return <Stamp kind={holds ? 'allowed' : 'blocked'} label={holds ? 'Holds' : 'Fails'} />;
}

/**
 * The bounded check that stands in for the proof while the proof job is not built: every call of a finite grid,
 * evaluated against the pack's ceiling and the stated property. It is evidence and says so.
 */
function BoundedCheckResult({ check }: { check: BoundedCheck }) {
  const { counterexample } = check;
  return (
    <div className="stack-tight">
      <p className="soft">
        Not a proof: {check.probesEvaluated.toLocaleString('en-GB')} sample calls were evaluated with the
        official evaluator. A rule that passes carries the label “Analysed, not proven”, never a stronger one.
      </p>
      <ul className="plain-list">
        {(['within_ceiling', 'has_property'] as const).map((name) => (
          <li key={name} className="row">
            <Holds holds={name === 'within_ceiling' ? check.withinCeiling : check.hasProperty} />
            <span>{BOUNDED_WORDS[name]}</span>
          </li>
        ))}
      </ul>
      {counterexample === undefined ? null : (
        <div className="note note--deny">
          <strong>A call that breaks it</strong> ({BOUNDED_WORDS[counterexample.check].toLowerCase()}, by{' '}
          {LANE_WORDS[counterexample.lane] ?? counterexample.lane}): {counterexample.explanation}
          <br />
          <span className="mono">
            {toolLabel(counterexample.tool)} · {describeCall(counterexample.input)}
          </span>
          {check.counterexampleCount > 1 ? (
            <>
              <br />
              <span className="small">{check.counterexampleCount - 1} more sample calls break it too.</span>
            </>
          ) : null}
        </div>
      )}
      {check.unsupported.length === 0 ? null : (
        <div className="note note--deny">
          <strong>Part of the check could not run, so it blocks:</strong>
          <ul className="bullets small">
            {check.unsupported.map((entry) => (
              <li key={entry}>{entry}</li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

/** The four visible steps of the path a sentence takes before it may enforce: draft, validate, check, replay. */
export function PipelineSteps({ pipeline }: { pipeline: CustomPolicyPipeline }) {
  const { proof, boundedCheck, replay, replayReport, validationFindings: findings } = pipeline;
  const running = pipeline.state === 'drafted';
  const failedChecks = proof?.checks.filter((check) => check.outcome !== 'passed') ?? [];
  const validateTone: LogTone = findings.length > 0 ? 'deny' : running ? 'plain' : 'allow';
  const boundedFailed =
    boundedCheck !== undefined &&
    (!boundedCheck.withinCeiling || !boundedCheck.hasProperty || boundedCheck.unsupported.length > 0);
  const proveTone: LogTone =
    proof !== undefined
      ? failedChecks.length > 0
        ? 'deny'
        : 'allow'
      : boundedCheck !== undefined
        ? boundedFailed
          ? 'deny'
          : 'warn'
        : running
          ? 'plain'
          : 'warn';
  const replayed = replay !== undefined || replayReport !== undefined;

  return (
    <LogLine label="Checks on your rule">
      <LogEntry tone="step" title="1. Drafted from your sentence">
        <blockquote className="quote">“{pipeline.sentence}”</blockquote>
        <div className="stack-tight">
          <h3 className="caption">The policy says</h3>
          <p>{pipeline.draftedPolicy.reading}</p>
        </div>
        <div className="stack-tight">
          <h3 className="caption">The property it must have says</h3>
          <p>{pipeline.draftedProperty.reading}</p>
        </div>
        <p className="small soft">
          Two separate drafts of the same sentence. If both read the way you meant it, the sentence was
          understood.
        </p>
        <details className="more">
          <summary>The exact text</summary>
          <div className="stack">
            <CodeBlock
              label={`Policy (${pipeline.draftedPolicy.language})`}
              code={pipeline.draftedPolicy.text}
            />
            <CodeBlock label="Property" code={pipeline.draftedProperty.text} />
          </div>
        </details>
      </LogEntry>

      <LogEntry tone={validateTone} title="2. Validated against your tools and existing policies">
        {findings.length === 0 ? (
          <p className="soft">{running ? 'Checking…' : 'No finding.'}</p>
        ) : (
          <ul className="plain-list">
            {findings.map((finding) => (
              <li key={`${finding.kind}-${finding.message}`} className="note note--deny">
                <strong>{FINDING_WORDS[finding.kind]}:</strong> {finding.message}
              </li>
            ))}
          </ul>
        )}
      </LogEntry>

      <LogEntry tone={proveTone} title="3. Checked against the ceiling">
        {proof === undefined && boundedCheck !== undefined ? (
          <BoundedCheckResult check={boundedCheck} />
        ) : proof === undefined ? (
          <p className="soft">
            {running
              ? 'Checking…'
              : pipeline.ruleClass === 'sequence'
                ? "A rule across several calls is not proven. It is replayed, and the pack's own limits stay in force."
                : 'Not proven: the automatic proof is not available for this rule. It carries the label below, never a stronger one.'}
          </p>
        ) : (
          <ul className="plain-list">
            {proof.checks.map((check) => (
              <li key={check.check} className="stack-tight">
                <div className="row">
                  <Stamp
                    kind={check.outcome === 'passed' ? 'allowed' : 'blocked'}
                    label={
                      check.outcome === 'passed'
                        ? 'Holds'
                        : check.outcome === 'timeout'
                          ? 'Not decided in time'
                          : 'Fails'
                    }
                  />
                  <span>{CHECK_WORDS[check.check]}</span>
                </div>
                {check.counterexample === undefined ? null : (
                  <div className="note note--deny">
                    <strong>A call that breaks it:</strong> {check.counterexample.explanation}
                    <br />
                    <span className="mono">{describeCall(check.counterexample.input)}</span>
                  </div>
                )}
              </li>
            ))}
          </ul>
        )}
      </LogEntry>

      <LogEntry tone={replayed ? 'allow' : 'plain'} title="4. Replayed against past calls">
        {replayReport !== undefined && replay === undefined ? (
          <>
            <p>
              <strong>{REPLAY_SOURCE_WORDS[replaySource(replayReport)]}</strong> (
              {replayReport.sessionsReplayed} {replayReport.sessionsReplayed === 1 ? 'session' : 'sessions'}
              ).{' '}
              {replaySource(replayReport) === 'pack_fixtures'
                ? 'Your workspace has no recorded run yet, so they show how the rule behaves, not how your runs did.'
                : ''}{' '}
              {countWords(replayReport.changes.filter((change) => change.change === 'newly_denied').length)}{' '}
              would now be blocked,{' '}
              {countWords(
                replayReport.changes.filter((change) => change.change === 'newly_allowed').length,
              ).toLowerCase()}{' '}
              would now be allowed.
            </p>
            {replayReport.changes.length === 0 ? null : (
              <ul className="bullets small">
                {replayReport.changes.map((change) => (
                  <li key={`${change.sessionId}-${change.callIndex}`}>
                    {change.change === 'newly_denied' ? 'Would now be blocked' : 'Would now be allowed'}:{' '}
                    {toolLabel(change.tool)}, call {change.callIndex + 1} of{' '}
                    <span className="mono">{change.sessionId}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        ) : replay === undefined ? (
          <p className="soft">
            {pipeline.state === 'blocked' ? 'Not replayed: an earlier check stopped it.' : 'Replaying…'}
          </p>
        ) : (
          <>
            <p>
              {replay.sessionsReplayed} recorded runs replayed. {replay.newlyDenied.length} past{' '}
              {replay.newlyDenied.length === 1 ? 'call' : 'calls'} would now be blocked,{' '}
              {replay.newlyAllowed.length} would now be allowed.
            </p>
            {replay.newlyDenied.length === 0 ? null : (
              <ul className="bullets small">
                {replay.newlyDenied.map((call) => (
                  <li key={`${call.runId}-${call.stepId}`}>
                    Would have been blocked: {toolLabel(call.tool)} in step {call.stepId} of{' '}
                    <span className="mono">{call.runId}</span>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </LogEntry>
    </LogLine>
  );
}

/** "No past call", "1 past call", "3 past calls". */
function countWords(count: number): string {
  return count === 0 ? 'No past call' : count === 1 ? '1 past call' : `${count} past calls`;
}

export interface CustomRuleDrawerProps {
  open: boolean;
  tools: readonly ToolDescriptor[];
  onClose: () => void;
}

/** A rule of the tenant's own, from one sentence to enforcement, with every check in view. */
export function CustomRuleDrawer({ open, tools, onClose }: CustomRuleDrawerProps) {
  const notify = useToast();
  const [sentence, setSentence] = useState('');
  const [chosen, setChosen] = useState<readonly McpToolName[]>([]);
  const [pipelineId, setPipelineId] = useState<string>();
  const [draftedBy, setDraftedBy] = useState<string>();
  const [policyRead, setPolicyRead] = useState(false);
  const [propertyRead, setPropertyRead] = useState(false);
  const draft = useMutation('draftCustomPolicy');
  const confirm = useMutation('confirmCustomPolicy', ['listPolicies', 'getCustomPolicy']);
  const fetched = useRoute('getCustomPolicy', pipelineId === undefined ? null : { params: { pipelineId } });
  const pipeline = fetched.data?.pipeline;
  const running = pipeline?.state === 'drafted';
  useRoute(
    'getCustomPolicy',
    pipelineId === undefined ? null : { params: { pipelineId } },
    running ? { refetchMs: PIPELINE_REFRESH_MS } : {},
  );
  const writable = tools.filter((tool) => tool.risk !== 'read');

  const forget = () => {
    setPipelineId(undefined);
    setDraftedBy(undefined);
    setPolicyRead(false);
    setPropertyRead(false);
  };

  // biome-ignore lint/correctness/useExhaustiveDependencies: `forget` only resets this drawer's own state.
  useEffect(() => {
    if (!open) {
      forget();
    }
  }, [open]);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const started = await draft.run({ body: { sentence: sentence.trim(), tools: [...chosen] } });
    if (started !== undefined) {
      setPipelineId(started.pipeline.pipelineId);
      setDraftedBy(started.modelId);
    }
  };

  const confirmReadings = async () => {
    if (pipelineId === undefined || !policyRead || !propertyRead) {
      return;
    }
    const done = await confirm.run({
      params: { pipelineId },
      body: { policyReadingConfirmed: policyRead, propertyReadingConfirmed: propertyRead },
    });
    if (done !== undefined) {
      notify(
        'Your rule is logging on test: it records what it would block and blocks nothing yet. Enforce it from its card once you have checked what it logged.',
      );
      setSentence('');
      setChosen([]);
      onClose();
    }
  };

  const startOver = (
    <Button
      onClick={() => {
        forget();
        draft.reset();
      }}
    >
      Write another sentence
    </Button>
  );

  return (
    <Drawer
      open={open}
      title="Write a rule"
      onClose={onClose}
      footer={
        pipeline === undefined ? (
          <Button
            variant="primary"
            type="submit"
            form="rule-form"
            busy={draft.pending || (pipelineId !== undefined && fetched.status === 'loading')}
            disabled={chosen.length === 0}
          >
            Draft and check
          </Button>
        ) : pipeline.state === 'awaiting_confirmation' ? (
          <>
            {startOver}
            <Button
              variant="primary"
              busy={confirm.pending}
              disabled={!policyRead || !propertyRead}
              onClick={() => void confirmReadings()}
            >
              Confirm and start logging on test
            </Button>
          </>
        ) : (
          startOver
        )
      }
    >
      {pipeline === undefined ? (
        <form id="rule-form" className="stack-loose" onSubmit={(event) => void submit(event)}>
          <TextArea
            label="Your rule, in one sentence"
            hint="For example: A weight correction that lowers the declared weight needs approval."
            value={sentence}
            maxLength={1000}
            required
            onChange={(event) => setSentence(event.target.value)}
          />
          <fieldset className="fieldset">
            <legend>Which tools is it about?</legend>
            {writable.map((tool) => (
              <Checkbox
                key={tool.mcpName}
                label={toolLabel(tool.mcpName)}
                detail={tool.description}
                checked={chosen.includes(tool.mcpName)}
                onChange={(event) =>
                  setChosen((current) =>
                    event.target.checked
                      ? [...current, tool.mcpName]
                      : current.filter((name) => name !== tool.mcpName),
                  )
                }
              />
            ))}
          </fieldset>
          <p className="note">
            A rule of your own may allow anything the pack's ceiling allows, and nothing beyond it. Nothing is
            created in prod from here.
          </p>
          {draft.error === undefined ? null : (
            <ErrorNote what="The rule could not be drafted." error={draft.error} />
          )}
          {fetched.status !== 'error' ? null : (
            <ErrorNote
              what="The checks could not be loaded."
              error={fetched.error}
              onRetry={fetched.refetch}
            />
          )}
        </form>
      ) : (
        <>
          <PipelineSteps pipeline={pipeline} />
          {draftedBy === undefined ? null : (
            <p className="small soft">
              Drafted by the model <span className="mono">{draftedBy}</span>. Nothing it drafted enforces
              before you confirm both readings.
            </p>
          )}
          {pipeline.state === 'blocked' ? (
            <p className="note note--deny">
              <strong>Refused.</strong> A check failed, so nothing was created. Change the sentence and try
              again.
            </p>
          ) : pipeline.state === 'awaiting_confirmation' ? (
            <div className="stack">
              <fieldset className="fieldset">
                <legend>Do both readings say what you meant?</legend>
                <Checkbox
                  label="The policy reads the way I meant my sentence"
                  detail={pipeline.draftedPolicy.reading}
                  checked={policyRead}
                  onChange={(event) => setPolicyRead(event.target.checked)}
                />
                <Checkbox
                  label="The property reads the way I meant my sentence"
                  detail={pipeline.draftedProperty.reading}
                  checked={propertyRead}
                  onChange={(event) => setPropertyRead(event.target.checked)}
                />
              </fieldset>
              <p>
                If you confirm, the rule starts on test in logging only: it records what it would block and
                blocks nothing until you enforce it. It carries this label:
              </p>
              <div className="row">
                <AssuranceStamp label={pipeline.assurance} />
                <span className="small soft">{ASSURANCE_MEANING[pipeline.assurance]}</span>
              </div>
            </div>
          ) : null}
          {confirm.error === undefined ? null : (
            <ErrorNote what="The rule could not be confirmed." error={confirm.error} />
          )}
        </>
      )}
    </Drawer>
  );
}
