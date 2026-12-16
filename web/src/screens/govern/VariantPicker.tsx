import type {
  AssuranceLabel,
  PolicyVariant,
  StaleCompiledVersion,
  VariantReport,
  VariantSelection,
} from '@bosun/contracts';
import { useEffect, useState } from 'react';
import { Link } from 'react-router';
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
import { REPLAY_SOURCE_WORDS, variantTitle } from './plain.ts';

export interface VariantPickerProps {
  variants: readonly PolicyVariant[];
  selections: readonly VariantSelection[];
  /** Live versions compiled under an earlier choice (D-033). The control plane always sends the list. */
  staleVersions?: readonly StaleCompiledVersion[] | undefined;
}

/**
 * For a stale version in prod: the workflow's version live in test, when the variant gate would let it replace
 * the stale one. It must be another version, stale for no tool, since the gate checks every variant group a
 * bundle binds, and compiled under the selected option: its bundle carries that option among its policy
 * candidates, which is how the control plane tells what a version was compiled under (D-033). `null` when there
 * is no such version (or it could not be read: compiling is then the safe advice); `undefined` while it is being
 * looked up. The promotion's other checks are not looked at here.
 */
export function useInLineTestVersion(
  entry: StaleCompiledVersion,
  stale: readonly StaleCompiledVersion[],
): number | null | undefined {
  const inProd = entry.environment === 'prod';
  const workflow = useRoute('getWorkflow', inProd ? { params: { name: entry.workflow } } : null);
  const live = workflow.data?.workflow.live.test;
  const testIsStale = stale.some(
    (other) => other.workflow === entry.workflow && other.environment === 'test',
  );
  const candidate = live === undefined || live === entry.version || testIsStale ? undefined : live;
  const bundle = useRoute(
    'getBundle',
    candidate === undefined ? null : { params: { name: entry.workflow, version: candidate } },
  );
  if (!inProd) {
    return null;
  }
  if (workflow.status === 'loading') {
    return undefined;
  }
  if (candidate === undefined) {
    return null;
  }
  if (bundle.status === 'loading') {
    return undefined;
  }
  const compiledUnderSelection = bundle.data?.bundle.policyCandidates.some(
    (policy) => policy.name === entry.selectedVariant,
  );
  return compiledUnderSelection === true ? candidate : null;
}

/**
 * One stale version, and what brings it in line as far as the limit goes: the test version once it is compiled
 * under the selection, else a new version. A promotion to prod has further checks, which this note does not
 * promise.
 */
function StaleVersion({
  entry,
  stale,
  variants,
}: {
  entry: StaleCompiledVersion;
  stale: readonly StaleCompiledVersion[];
  variants: readonly PolicyVariant[];
}) {
  const inLine = useInLineTestVersion(entry, stale);
  const describe = `/describe/${entry.workflow}`;
  return (
    <li>
      <Link to={describe}>
        {entry.workflow}@{entry.version}
      </Link>{' '}
      in {entry.environment} (
      {entry.compiledVariant === undefined
        ? 'compiled before a limit could be chosen'
        : `compiled under ${variantTitle(variants, entry.compiledVariant)}`}
      ).{' '}
      {inLine === undefined ? null : inLine === null ? (
        'Compile a new version to bring it in line.'
      ) : (
        <>
          {entry.workflow}@{inLine}, live in test, is already compiled under{' '}
          {variantTitle(variants, entry.selectedVariant)}, so this limit does not hold it back from prod; the
          promotion's other checks still apply.{' '}
          {/* Describe opens the latest version unless told which: a newer draft must not hide this one. */}
          <Link to={`${describe}?version=${inLine}`}>
            Open {entry.workflow}@{inLine} to promote it
          </Link>
          .
        </>
      )}
    </li>
  );
}

/**
 * Live versions still bounded by the limit they were compiled under, not the one selected now (D-033). Prod does
 * not block them, so the owner has to see them to bring them in line: a calm note, each version with its next
 * step, one click from Describe.
 */
export function StaleVersionsNote({
  stale,
  variants,
}: {
  stale: readonly StaleCompiledVersion[];
  variants: readonly PolicyVariant[];
}) {
  if (stale.length === 0) {
    return null;
  }
  return (
    <div className="note stack-tight">
      <p>Still running under an earlier limit:</p>
      <ul className="plain-list">
        {stale.map((entry) => (
          <StaleVersion
            key={`${entry.workflow}@${entry.version}:${entry.environment}:${entry.tool}`}
            entry={entry}
            stale={stale}
            variants={variants}
          />
        ))}
      </ul>
    </div>
  );
}

const VERIFICATION_WORDS: Record<VariantReport['verification']['status'], string> = {
  not_run: 'Not verified: verification has not run on this pack.',
  verified: 'Verified.',
  failed: 'Verification ran and did not prove this pack.',
};

/** The button that opens the chosen variant's report, named after what the report is. */
const REPORT_BUTTON: Record<AssuranceLabel, string> = {
  verified: 'See the verification report',
  proven_per_call: 'See the proof report',
  analysed: 'See the analysis report',
  tested: 'See the test report',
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
  const { source } = replay;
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
  onSelected,
}: {
  variant: PolicyVariant;
  chosen: boolean;
  onClose: () => void;
  /** The live versions the selection leaves behind, as its response lists them. */
  onSelected: (stale: readonly StaleCompiledVersion[]) => void;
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
      onSelected(done.staleVersions ?? []);
      onClose();
      notify(
        `“${variant.title}” is selected. It enforces on test now; prod takes it with the next version compiled under it.`,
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
        Your choice enforces on test at once, and only on test. Prod takes it only with a workflow version
        compiled under it: compile a new version, then promote it. Whatever you select, the platform's
        baseline still caps this tool.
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
export function VariantPicker({ variants, selections, staleVersions }: VariantPickerProps) {
  const personName = usePersonName(selections.map((selection) => selection.selectedBy));
  const [reviewing, setReviewing] = useState<PolicyVariant>();
  // Right after a selection its response says what it left behind, until the list is fetched again.
  const [afterSelection, setAfterSelection] = useState<readonly StaleCompiledVersion[]>();
  useEffect(() => {
    if (staleVersions !== undefined) {
      setAfterSelection(undefined);
    }
  }, [staleVersions]);
  const stale = afterSelection ?? staleVersions ?? [];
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
                      actions={
                        <Button onClick={() => setReviewing(variant)}>
                          {isChosen ? REPORT_BUTTON[variant.assurance] : 'Review and select'}
                        </Button>
                      }
                    >
                      <p>{variant.summary}</p>
                      {isChosen && chosen !== undefined ? (
                        <p className="small">
                          <strong>Selected</strong> by {personName(chosen.selectedBy)} on{' '}
                          {formatDateTime(chosen.selectedAt)}
                        </p>
                      ) : null}
                    </Card>
                  );
                })}
            </div>
          </div>
        );
      })}

      <StaleVersionsNote stale={stale} variants={variants} />

      {reviewing === undefined ? null : (
        <ReviewDrawer
          key={reviewing.variantId}
          variant={reviewing}
          chosen={selections.some((selection) => selection.variantId === reviewing.variantId)}
          onClose={() => setReviewing(undefined)}
          onSelected={setAfterSelection}
        />
      )}
    </>
  );
}
