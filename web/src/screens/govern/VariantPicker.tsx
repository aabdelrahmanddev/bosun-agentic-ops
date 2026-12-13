import type { PolicyVariant, VariantReport, VariantSelection } from '@bosun/contracts';
import { useState } from 'react';
import { useMutation, useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { Button } from '../../ui/Button.tsx';
import { Card } from '../../ui/Card.tsx';
import { CodeBlock } from '../../ui/CodeBlock.tsx';
import { Drawer } from '../../ui/Drawer.tsx';
import { formatDateTime, toolLabel } from '../../ui/format.ts';
import { ASSURANCE_MEANING, AssuranceStamp, Stamp } from '../../ui/Stamp.tsx';
import { Async, ErrorNote, Skeleton } from '../../ui/States.tsx';
import { useToast } from '../../ui/Toast.tsx';
import { REPLAY_SOURCE_WORDS, replaySource } from './plain.ts';

export interface VariantPickerProps {
  variants: readonly PolicyVariant[];
  selections: readonly VariantSelection[];
}

const VERIFICATION_WORDS: Record<VariantReport['verification']['status'], string> = {
  not_run: 'Not verified: verification has not run on this pack.',
  verified: 'Verified.',
  failed: 'Verification ran and did not prove this pack.',
};

/**
 * The report a person reads before choosing: which verification report exists, else the variant report itself
 * (its route), so that the selection records what was actually on screen.
 */
export function reportShownRef(variant: PolicyVariant, report: VariantReport): string {
  return report.verification.reportRef ?? variant.replayReportRef;
}

/** What was established for a variant: the verification run, and the replay over recorded or sample sessions. */
function ReportBody({ report }: { report: VariantReport }) {
  const { verification, replay } = report;
  const source = replaySource(replay);
  return (
    <div className="stack">
      <div className="stack-tight">
        <h3 className="caption">Verification ({verification.tool})</h3>
        <p className={verification.status === 'verified' ? undefined : 'note note--warn'}>
          <strong>{VERIFICATION_WORDS[verification.status]}</strong> {verification.note}
        </p>
        {verification.reportRef === undefined ? null : (
          <p className="small soft">
            Report: <span className="mono">{verification.reportRef}</span>
          </p>
        )}
      </div>
      <div className="stack-tight">
        <h3 className="caption">How it would have decided past sessions</h3>
        <p>
          <strong>{REPLAY_SOURCE_WORDS[source]}</strong> ({replay.sessions.length}{' '}
          {replay.sessions.length === 1 ? 'session' : 'sessions'}).{' '}
          {source === 'pack_fixtures'
            ? 'Your workspace has no recorded run yet, so they show how the limit behaves, not how your runs did.'
            : ''}
        </p>
        <ul className="plain-list">
          {replay.sessions.map((session) => (
            <li key={session.sessionId} className="row-spread">
              <span>
                {session.title}
                <span className="small soft">
                  {' '}
                  · {session.calls} {session.calls === 1 ? 'call' : 'calls'} ·{' '}
                  {session.firstDenial === null
                    ? 'every call allowed'
                    : `blocked from call ${session.firstDenial + 1}`}
                </span>
              </span>
              {session.synthetic ? <Stamp kind="neutral" label="Sample" /> : null}
            </li>
          ))}
        </ul>
        <p className="small soft">Report generated {formatDateTime(report.generatedAt)}.</p>
      </div>
    </div>
  );
}

function ReviewDrawer({
  variant,
  chosen,
  onClose,
}: {
  variant: PolicyVariant;
  chosen: boolean;
  onClose: () => void;
}) {
  const notify = useToast();
  const report = useRoute('getVariantReport', { params: { variantId: variant.variantId } });
  const select = useMutation('selectPolicyVariant', ['listPolicyVariants', 'listPolicies']);

  const confirm = async () => {
    if (report.data === undefined) {
      return;
    }
    const done = await select.run({
      body: {
        tool: variant.tool,
        variantId: variant.variantId,
        reportShownRef: reportShownRef(variant, report.data),
      },
    });
    if (done !== undefined) {
      onClose();
      notify(
        `“${variant.title}” is selected. It enforces on test now; prod takes it when a version is next promoted there.`,
        'allow',
      );
    }
  };

  return (
    <Drawer
      open
      title={variant.title}
      onClose={onClose}
      footer={
        chosen ? undefined : (
          <Button
            variant="primary"
            busy={select.pending}
            disabled={report.data === undefined}
            onClick={() => void confirm()}
          >
            Select this limit
          </Button>
        )
      }
    >
      <p className="statement">{variant.summary}</p>
      <div className="stack-tight">
        <h3 className="caption">What was established</h3>
        <p>{variant.proofStatement}</p>
        <div className="row">
          <AssuranceStamp label={variant.assurance} />
          <span className="small soft">{ASSURANCE_MEANING[variant.assurance]}</span>
        </div>
      </div>
      <Async query={report} what="The variant's report" skeleton={<Skeleton lines={4} />}>
        {(data) => <ReportBody report={data} />}
      </Async>
      <dl className="facts">
        <div>
          <dt>Pack</dt>
          <dd>
            {variant.pack.name} v{variant.pack.version}
          </dd>
        </div>
      </dl>
      <p className="note">
        Your choice enforces on test at once, and only on test. Prod takes it when a workflow version is next
        promoted to prod. Whatever you select, the platform's baseline still caps this tool.
      </p>
      <p className="small soft">
        The run limit the gateway's ledger counts is compiled into each workflow version, so on test a version
        that is already running keeps counting its old run limit until the next version is compiled and
        promoted.
      </p>
      <CodeBlock label={`Policy text (${variant.language})`} code={variant.text} />
      {select.error === undefined ? null : (
        <ErrorNote what="The variant could not be selected." error={select.error} />
      )}
    </Drawer>
  );
}

/**
 * The limits a pack offers for a sensitive tool. Each carries the label its checks earned, shown as it is:
 * choosing one means reading what was established, and how the limit would have decided past sessions.
 */
export function VariantPicker({ variants, selections }: VariantPickerProps) {
  const personName = usePersonName(selections.map((selection) => selection.selectedBy));
  const [reviewing, setReviewing] = useState<PolicyVariant>();
  const tools = [...new Set(variants.map((variant) => variant.tool))];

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
                      aside={<AssuranceStamp label={variant.assurance} />}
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
                          {isChosen ? 'See what was established' : 'Review and select'}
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
        <ReviewDrawer
          key={reviewing.variantId}
          variant={reviewing}
          chosen={selections.some((selection) => selection.variantId === reviewing.variantId)}
          onClose={() => setReviewing(undefined)}
        />
      )}
    </>
  );
}
