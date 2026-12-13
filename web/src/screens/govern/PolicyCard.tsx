import type { PolicyRecord, PolicyVariant } from '@bosun/contracts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { formatDateTime, shortHash, toolLabel } from '../../ui/format.ts';
import { ASSURANCE_MEANING, Stamp } from '../../ui/Stamp.tsx';
import { enforcementWords, KIND_WORDS, plainRule } from './plain.ts';

export interface PolicyCardProps {
  policy: PolicyRecord;
  variants: readonly PolicyVariant[];
  onOpen: () => void;
}

/** A policy as a person reads it: how far it was checked, what it says, where it is in force. */
export function PolicyCard({ policy, variants, onOpen }: PolicyCardProps) {
  const rule = plainRule(policy, variants);
  return (
    <Card
      level={3}
      title={policy.title}
      aside={<Stamp kind={policy.assurance} title={ASSURANCE_MEANING[policy.assurance]} />}
    >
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
}

/** The exact policy, one click away: its text, what its label claims, and where it came from. */
export function PolicyDrawer({ policy, variants, onClose }: PolicyDrawerProps) {
  if (policy === undefined) {
    return null;
  }
  const { provenance } = policy;
  return (
    <Drawer open title={policy.title} onClose={onClose}>
      <p className="statement">{plainRule(policy, variants)}</p>
      <div className="row">
        <Stamp kind={policy.assurance} />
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
      <CodeBlock label={`Policy text (${policy.language})`} code={policy.text} />
    </Drawer>
  );
}
