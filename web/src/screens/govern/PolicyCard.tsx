import type { PolicyRecord, PolicyVariant } from '@bosun/contracts';
import { useMutation } from '../../api/hooks.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { formatDateTime, shortHash, toolLabel } from '../../ui/format.ts';
import { ASSURANCE_MEANING, AssuranceStamp } from '../../ui/Stamp.tsx';
import { ErrorNote } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { enforcementWords, KIND_WORDS, nextActivation, plainRule } from './plain.ts';

export interface PolicyCardProps {
  policy: PolicyRecord;
  variants: readonly PolicyVariant[];
  onOpen: () => void;
}

/** A policy as a person reads it: how far it was checked, what it says, where it is in force. */
export function PolicyCard({ policy, variants, onOpen }: PolicyCardProps) {
  const rule = plainRule(policy, variants);
  return (
    <Card level={3} title={policy.title} aside={<AssuranceStamp label={policy.assurance} />}>
      {rule === policy.title ? null : <p>{rule}</p>}
      <p className="small soft">
        {KIND_WORDS[policy.kind]} · {enforcementWords(policy)}
      </p>
      <div>
        <Button onClick={onOpen}>See the policy</Button>
      </div>
    </Card>
  );
}

export interface PolicyDrawerProps {
  policy: PolicyRecord | undefined;
  variants: readonly PolicyVariant[];
  onClose: () => void;
  /**
   * Offer the next step of a custom policy's soak (log-only, then enforce, test before prod). Only the Govern
   * screen does; the run log shows the policy and nothing else.
   */
  manage?: boolean;
}

/** The exact policy, one click away: its text, what its label claims, and where it came from. */
export function PolicyDrawer({ policy, variants, onClose, manage = false }: PolicyDrawerProps) {
  const notify = useToast();
  const activate = useMutation('setPolicyActivation', ['listPolicies']);
  if (policy === undefined) {
    return null;
  }
  const { provenance } = policy;
  const step = manage ? nextActivation(policy) : undefined;

  const advance = async () => {
    if (step === undefined) {
      return;
    }
    const done = await activate.run({
      params: { policyId: policy.policyId },
      body: { environment: step.environment, mode: step.mode },
    });
    if (done !== undefined) {
      notify(
        step.mode === 'ENFORCE'
          ? `“${policy.title}” is enforcing on ${step.environment}.`
          : `“${policy.title}” is logging on ${step.environment}. It blocks nothing yet.`,
        step.mode === 'ENFORCE' ? 'allow' : undefined,
      );
      onClose();
    }
  };

  return (
    <Drawer
      open
      title={policy.title}
      onClose={onClose}
      footer={
        step === undefined ? undefined : (
          <Button variant="primary" busy={activate.pending} onClick={() => void advance()}>
            {step.action}
          </Button>
        )
      }
    >
      <p className="statement">{plainRule(policy, variants)}</p>
      <div className="row">
        <AssuranceStamp label={policy.assurance} />
        <span className="small soft">{ASSURANCE_MEANING[policy.assurance]}</span>
      </div>
      <dl className="facts">
        <div>
          <dt>Origin</dt>
          <dd>
            {KIND_WORDS[policy.kind]}
            {provenance.pack === undefined ? '' : `, ${provenance.pack.name} v${provenance.pack.version}`}
          </dd>
        </div>
        {provenance.sentence === undefined || provenance.sentence === policy.reading ? null : (
          <div>
            <dt>Your sentence</dt>
            <dd>“{provenance.sentence}”</dd>
          </div>
        )}
        <div>
          <dt>In force</dt>
          <dd>{enforcementWords(policy)}</dd>
        </div>
        <div>
          <dt>Applies to</dt>
          <dd>{policy.tools.length === 0 ? 'Every tool' : policy.tools.map(toolLabel).join(', ')}</dd>
        </div>
        {provenance.procedureRef === undefined ? null : (
          <div>
            <dt>Written procedure</dt>
            <dd>{provenance.procedureRef}</dd>
          </div>
        )}
        {provenance.ontologyRules === undefined || provenance.ontologyRules.length === 0 ? null : (
          <div>
            <dt>Ontology rules</dt>
            <dd>{provenance.ontologyRules.join(', ')}</dd>
          </div>
        )}
        <div>
          <dt>Text hash</dt>
          <dd className="mono" title={policy.textHash}>
            {shortHash(policy.textHash)}
          </dd>
        </div>
        <div>
          <dt>Last changed</dt>
          <dd>{formatDateTime(policy.updatedAt)}</dd>
        </div>
      </dl>
      {step === undefined ? null : (
        <p className="note">
          <strong>Next:</strong> {step.effect} A rule enforces only after it logged in the same environment,
          and reaches prod only after it enforces on test.
        </p>
      )}
      {activate.error === undefined ? null : (
        <ErrorNote what="The rule could not be moved to its next step." error={activate.error} />
      )}
      <CodeBlock label={`Policy text (${policy.language})`} code={policy.text} />
    </Drawer>
  );
}
