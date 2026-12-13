import type { PolicyVariant, VariantSelection } from '@bosun/contracts';
import { useState } from 'react';
import { useMutation } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { formatDateTime, toolLabel } from '../../ui/format.ts';
import { ASSURANCE_MEANING, Stamp } from '../../ui/Stamp.tsx';
import { ErrorNote } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';

export interface VariantPickerProps {
  variants: readonly PolicyVariant[];
  selections: readonly VariantSelection[];
}

/**
 * The limits a pack offers for a sensitive tool. Each was verified once, by the pack's engineers; choosing
 * one means reading what was proven and confirming. It enforces on test at once.
 */
export function VariantPicker({ variants, selections }: VariantPickerProps) {
  const notify = useToast();
  const personName = usePersonName();
  const [reviewing, setReviewing] = useState<PolicyVariant>();
  const select = useMutation('selectPolicyVariant', ['listPolicyVariants', 'listPolicies']);
  const tools = [...new Set(variants.map((variant) => variant.tool))];

  const confirm = async (variant: PolicyVariant) => {
    const done = await select.run({
      body: {
        tool: variant.tool,
        variantId: variant.variantId,
        reportShownRef: variant.verificationReportRef,
      },
    });
    if (done !== undefined) {
      setReviewing(undefined);
      notify(`“${variant.title}” is enforcing on test.`, 'allow');
    }
  };

  return (
    <>
      {tools.map((tool) => {
        const chosen = selections.find((selection) => selection.tool === tool);
        return (
          <div key={tool} className="stack">
            <h3 className="caption">For {toolLabel(tool)}</h3>
            <div className="grid-cards">
              {variants
                .filter((variant) => variant.tool === tool)
                .map((variant) => {
                  const isChosen = chosen?.variantId === variant.variantId;
                  return (
                    <Card
                      key={variant.variantId}
                      level={3}
                      tone={isChosen ? 'accent' : 'plain'}
                      title={variant.title}
                      aside={<Stamp kind="verified" title={ASSURANCE_MEANING.verified} />}
                    >
                      <p>{variant.summary}</p>
                      {isChosen && chosen !== undefined ? (
                        <p className="small">
                          <strong>Selected</strong> by {personName(chosen.selectedBy)} on{' '}
                          {formatDateTime(chosen.selectedAt)}
                        </p>
                      ) : null}
                      <div>
                        <Button onClick={() => setReviewing(variant)}>
                          {isChosen ? 'See what was proven' : 'Review and select'}
                        </Button>
                      </div>
                    </Card>
                  );
                })}
            </div>
          </div>
        );
      })}

      {reviewing === undefined ? null : (
        <Drawer
          open
          title={reviewing.title}
          onClose={() => setReviewing(undefined)}
          footer={
            selections.some((selection) => selection.variantId === reviewing.variantId) ? undefined : (
              <Button variant="primary" busy={select.pending} onClick={() => void confirm(reviewing)}>
                Select and enforce on test
              </Button>
            )
          }
        >
          <p className="statement">{reviewing.summary}</p>
          <div className="stack-tight">
            <h3 className="caption">What was proven</h3>
            <p>{reviewing.proofStatement}</p>
            <div className="row">
              <Stamp kind="verified" />
              <span className="small soft">{ASSURANCE_MEANING.verified}</span>
            </div>
          </div>
          <dl className="facts">
            <div>
              <dt>Pack</dt>
              <dd>
                {reviewing.pack.name} v{reviewing.pack.version}
              </dd>
            </div>
            <div>
              <dt>Verification report</dt>
              <dd className="mono">{reviewing.verificationReportRef}</dd>
            </div>
            <div>
              <dt>Replay report</dt>
              <dd className="mono">{reviewing.replayReportRef}</dd>
            </div>
          </dl>
          <p className="note">
            Your choice is recorded with the report you were shown. Whatever you select, the platform's
            baseline still caps this tool, and the baseline wins.
          </p>
          <CodeBlock label={`Policy text (${reviewing.language})`} code={reviewing.text} />
          {select.error === undefined ? null : (
            <ErrorNote what="The variant could not be selected." error={select.error} />
          )}
        </Drawer>
      )}
    </>
  );
}
