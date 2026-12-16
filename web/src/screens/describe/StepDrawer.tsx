import type {
  AgentDefinition,
  ApprovalRouting,
  McpToolName,
  Step,
  ToolDescriptor,
  ToolStep,
  WorkflowDraft,
} from '@bosun/contracts';
import { type FormEvent, useState } from 'react';
import { Button } from '../../ui/Button.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { Checkbox, Field, Select, TextArea } from '../../ui/Field.tsx';
import { KIND_WORD } from '../../ui/Flow.tsx';
import { fieldLabel, formatIsoDuration, listWords, toolLabel } from '../../ui/format.ts';

const EXPIRY_CHOICES = ['PT1H', 'PT4H', 'PT8H', 'PT24H', 'PT72H'];

const RISK_WORDS: Record<ToolDescriptor['risk'], string> = {
  read: 'Read: changes nothing',
  low: 'Low-risk write: reversible',
  write: 'Write: changes a system of record',
  monetary: 'Monetary: moves or commits money',
  destructive: 'Destructive: cannot be undone',
  external: 'External: visible outside the company',
};

const ROLE_PATTERN = '[a-z][a-z0-9]*(-[a-z0-9]+)*';

function RoutingFields({
  routing,
  onChange,
}: {
  routing: ApprovalRouting;
  onChange: (routing: ApprovalRouting) => void;
}) {
  const choices = EXPIRY_CHOICES.includes(routing.expires)
    ? EXPIRY_CHOICES
    : [routing.expires, ...EXPIRY_CHOICES];
  return (
    <>
      <Field
        label="Who approves"
        hint="A role of your workspace, for example ops-approver."
        value={routing.role}
        pattern={ROLE_PATTERN}
        required
        onChange={(event) => onChange({ ...routing, role: event.target.value })}
      />
      <Select
        label="The request expires after"
        value={routing.expires}
        onChange={(event) => onChange({ ...routing, expires: event.target.value })}
      >
        {choices.map((choice) => (
          <option key={choice} value={choice}>
            {formatIsoDuration(choice)}
          </option>
        ))}
      </Select>
      <Field
        label="Then escalate to (optional)"
        hint="The role the request moves to when nobody decided in time. Without one, the request ends."
        value={routing.escalateTo ?? ''}
        pattern={ROLE_PATTERN}
        onChange={(event) => {
          const { escalateTo: _dropped, ...rest } = routing;
          onChange(event.target.value === '' ? rest : { ...rest, escalateTo: event.target.value });
        }}
      />
    </>
  );
}

/**
 * Whether a tool step's call can be retried, in words. A key's fields read as on the approval screen ("container
 * no"), so "at most one effect per reference, container no and charge type". Without a key the platform's key
 * covers the run and the step, and in a `foreach` the item too (core `deriveIdempotencyKey`), so each item has its
 * own effect.
 */
export function retryWords(step: Pick<ToolStep, 'idempotency' | 'foreach'>): string {
  const { idempotency } = step;
  if (idempotency === undefined) {
    return 'A read';
  }
  if (idempotency.mode === 'none') {
    return 'No: never retried blind';
  }
  const per =
    idempotency.key !== undefined
      ? listWords(idempotency.key.map((field) => fieldLabel(field).toLowerCase()))
      : step.foreach === undefined
        ? 'run and step'
        : 'run, step and item';
  return `Yes: at most one effect per ${per}`;
}

export interface StepEdit {
  step: Step;
  /** The agent definition, when the step is an agent step and its tools were changed. */
  agent?: AgentDefinition;
}

export interface StepDrawerProps {
  draft: WorkflowDraft;
  step: Step;
  /** The gateway's tools, to choose an agent's tools from. */
  tools: readonly ToolDescriptor[];
  onApply: (edit: StepEdit) => void;
  onClose: () => void;
}

/** One step, opened from the drawing. What can be changed here is what an author decides; the rest is shown. */
export function StepDrawer({ draft, step: initial, tools, onApply, onClose }: StepDrawerProps) {
  const [step, setStep] = useState<Step>(initial);
  const initialAgent =
    initial.kind === 'agent'
      ? draft.spec.agents.find((agent) => `${agent.name}@${agent.version}` === initial.agent)
      : undefined;
  const [agent, setAgent] = useState(initialAgent);
  const descriptor = step.kind === 'tool' ? tools.find((tool) => tool.mcpName === step.tool) : undefined;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    onApply(agent === undefined ? { step } : { step, agent });
  };

  const toggleTool = (name: McpToolName, checked: boolean) => {
    if (agent !== undefined) {
      const kept = agent.tools.filter((tool) => tool !== name);
      setAgent({ ...agent, tools: checked ? [...kept, name] : kept });
    }
  };

  return (
    <Drawer
      open
      title={step.id}
      onClose={onClose}
      footer={
        <Button variant="primary" type="submit" form="step-form">
          Apply to the draft
        </Button>
      }
    >
      <form id="step-form" className="stack-loose" onSubmit={submit}>
        <p className="caption">{KIND_WORD[step.kind]}</p>
        <TextArea
          label="What this step is for"
          hint="For you and the reviewer. A model never sees it."
          value={step.description ?? ''}
          maxLength={500}
          onChange={(event) => {
            const { description: _dropped, ...rest } = step;
            setStep(event.target.value === '' ? rest : { ...rest, description: event.target.value });
          }}
        />

        {step.kind === 'tool' ? (
          <>
            <dl className="facts">
              <div>
                <dt>Calls</dt>
                <dd>{toolLabel(step.tool)}</dd>
              </div>
              <div>
                <dt>Risk</dt>
                <dd>
                  {descriptor === undefined ? (step.risk ?? 'Not stated') : RISK_WORDS[descriptor.risk]}
                </dd>
              </div>
              <div>
                <dt>If a later step fails</dt>
                <dd>
                  {step.compensate === undefined
                    ? 'Nothing to undo'
                    : step.compensate === 'none'
                      ? 'Cannot be undone, so it runs last'
                      : `Undone with ${toolLabel(step.compensate.tool)}`}
                </dd>
              </div>
              <div>
                <dt>Safe to retry</dt>
                <dd>{retryWords(step)}</dd>
              </div>
            </dl>
            {step.onDeny?.action === 'approval' ? (
              <fieldset className="fieldset">
                <legend>If policy blocks this call, a person is asked</legend>
                <div className="stack">
                  <RoutingFields
                    routing={step.onDeny}
                    onChange={(routing) => setStep({ ...step, onDeny: { ...routing, action: 'approval' } })}
                  />
                </div>
              </fieldset>
            ) : (
              <p className="note">
                If policy blocks this call,{' '}
                {step.onDeny?.action === 'escalate'
                  ? 'the run waits for an operator.'
                  : 'the run fails and its writes are undone.'}
              </p>
            )}
          </>
        ) : null}

        {step.kind === 'approval' ? (
          <RoutingFields routing={step.approval} onChange={(approval) => setStep({ ...step, approval })} />
        ) : null}

        {step.kind === 'rule' ? (
          <dl className="facts">
            <div>
              <dt>Evaluates</dt>
              <dd>{step.rules.join(', ')}</dd>
            </div>
            <div>
              <dt>Leaves through</dt>
              <dd>{step.ports.join(' or ')}</dd>
            </div>
          </dl>
        ) : null}

        {step.kind === 'agent' && agent !== undefined ? (
          <>
            <dl className="facts">
              <div>
                <dt>Agent</dt>
                <dd>{step.agent}</dd>
              </div>
              <div>
                <dt>Model</dt>
                <dd>The “{agent.modelRole}” model, pinned when the version compiles</dd>
              </div>
              <div>
                <dt>Limits</dt>
                <dd>
                  {agent.limits.maxTurns} turns, {agent.limits.maxToolCalls} tool calls
                </dd>
              </div>
            </dl>
            <fieldset className="fieldset">
              <legend>Tools the agent may call</legend>
              <p className="small soft">
                An agent proposes; it may hold reads and low-risk writes only. Anything else is refused when
                the version compiles.
              </p>
              {tools.map((tool) => (
                <Checkbox
                  key={tool.mcpName}
                  label={toolLabel(tool.mcpName)}
                  detail={RISK_WORDS[tool.risk]}
                  checked={agent.tools.includes(tool.mcpName)}
                  onChange={(event) => toggleTool(tool.mcpName, event.target.checked)}
                />
              ))}
            </fieldset>
            {draft.sops[agent.sop] === undefined ? null : (
              <details className="more">
                <summary>The agent's instructions</summary>
                <CodeBlock label={agent.sop} code={draft.sops[agent.sop] ?? ''} />
              </details>
            )}
          </>
        ) : null}
      </form>
    </Drawer>
  );
}
