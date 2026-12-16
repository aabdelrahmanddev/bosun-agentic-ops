import type { EnforcementMode, EnforcementState, PolicyRecord } from '@bosun/contracts';
import { useState } from 'react';
import { useRoute } from '../../api/hooks.ts';
import { usePersonName } from '../../app/people.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { formatDateTime } from '../../ui/format.ts';
import { Page } from '../../ui/Page.tsx';
import { Stamp } from '../../ui/Stamp.tsx';
import { Async, EmptyState, Skeleton } from '../../ui/States.tsx';
import { CustomRuleDrawer } from './CustomRule.tsx';
import { PolicyCard, PolicyDrawer } from './PolicyCard.tsx';
import { VariantPicker } from './VariantPicker.tsx';

const MODE_WORDS: Record<EnforcementMode, string> = { ENFORCE: 'Enforcing', LOG_ONLY: 'Logging only' };

/** The gateway's mode and the one last set in Bosun differ: a stack deploy reset it, or someone changed it outside. */
function Drift({ state, personName }: { state: EnforcementState; personName: (id: string) => string }) {
  const { environment, mode, recordedMode, recordedAt, recordedBy } = state;
  if (recordedMode === undefined || recordedMode === mode) {
    return null;
  }
  // Who set the recorded mode and when: present whenever a person set it, drift included.
  const lastSet = `Last set in Bosun: ${MODE_WORDS[recordedMode].toLowerCase()}${
    recordedBy === undefined ? '' : `, by ${personName(recordedBy)}`
  }${recordedAt === undefined ? '' : ` on ${formatDateTime(recordedAt)}`}.`;
  return mode === 'ENFORCE' ? (
    <p className="note note--warn">
      <strong>The gateway on {environment} enforces, but logging only was last set here.</strong> {lastSet} A
      stack deploy resets the gateway to enforcing; it never turns enforcement off. Calls on {environment} are
      blocked as the policies say. Switch to logging only again if you still want the soak.
    </p>
  ) : (
    <p className="note note--deny">
      <strong>The gateway on {environment} only logs, but enforcing was last set here.</strong> {lastSet} A
      deploy cannot cause this: it only resets towards enforcing. Someone changed the gateway outside Bosun,
      and every call on {environment} succeeds until it enforces again.
    </p>
  );
}

/** Each environment's policy engine as its gateway reports it, beside what was last set in Bosun. */
export function EnforcementModes({ environments }: { environments: readonly EnforcementState[] }) {
  const personName = usePersonName(environments.flatMap((state) => [state.updatedBy, state.recordedBy]));
  const logging = environments.filter((state) => state.mode === 'LOG_ONLY');
  const agrees = (state: EnforcementState) =>
    state.recordedMode === undefined || state.recordedMode === state.mode;
  return (
    <div className="stack-tight">
      <dl className="facts">
        {environments.map((state) => (
          <div key={state.environment}>
            <dt>Policy engine on {state.environment}</dt>
            <dd className="row">
              <Stamp
                kind={state.mode === 'ENFORCE' ? 'allowed' : 'waiting'}
                label={MODE_WORDS[state.mode]}
                title="As the gateway reports it now"
              />
              {!agrees(state) ? (
                <span className="small soft">as the gateway reports it</span>
              ) : state.updatedAt === undefined ? null : (
                <span className="small soft">
                  since {formatDateTime(state.updatedAt)}
                  {state.updatedBy === undefined ? '' : `, set by ${personName(state.updatedBy)}`}
                </span>
              )}
            </dd>
          </div>
        ))}
      </dl>
      {environments.map((state) => (
        <Drift key={state.environment} state={state} personName={personName} />
      ))}
      {logging.filter(agrees).length === 0 ? null : (
        <p className="note note--warn">
          <strong>
            Logging only on{' '}
            {logging
              .filter(agrees)
              .map((state) => state.environment)
              .join(' and ')}
            :
          </strong>{' '}
          every call succeeds there, whatever the policies say. Decisions are recorded, nothing is blocked.
        </p>
      )}
    </div>
  );
}

export function GovernScreen() {
  const { environment } = useServices();
  const policies = useRoute('listPolicies', {});
  const variants = useRoute('listPolicyVariants', {});
  const tools = useRoute('listTools', { query: { environment } });
  const enforcement = useRoute('getEnforcementMode', {});
  const [open, setOpen] = useState<PolicyRecord>();
  const [writing, setWriting] = useState(false);
  const variantList = variants.data?.variants ?? [];

  return (
    <Page
      title="Govern"
      lead="What agents and workflow steps may do. The rules are enforced outside the agent, on every call, whatever a model decides."
      action={
        <Button variant="primary" onClick={() => setWriting(true)}>
          Write a rule
        </Button>
      }
    >
      <Async query={enforcement} what="Where policies are enforced" skeleton={<Skeleton lines={2} />}>
        {(data) =>
          data.environments.length === 0 ? null : <EnforcementModes environments={data.environments} />
        }
      </Async>

      <section className="section" aria-labelledby="limits-title">
        <h2 className="section-title" id="limits-title">
          Limits from your pack
        </h2>
        <Async query={variants} what="The pack's limits" skeleton={<Skeleton block />}>
          {(data) =>
            data.variants.length === 0 ? (
              <EmptyState title="Your pack offers no limits to choose">
                Every call is still capped by the platform baseline below.
              </EmptyState>
            ) : (
              <VariantPicker
                variants={data.variants}
                selections={data.selections}
                staleVersions={data.staleVersions}
              />
            )
          }
        </Async>
      </section>

      <section className="section" aria-labelledby="rules-title">
        <h2 className="section-title" id="rules-title">
          Your own rules
        </h2>
        <Async query={policies} what="The policies" skeleton={<Skeleton block />}>
          {(data) => {
            const own = data.policies.filter((policy) => policy.kind === 'custom');
            const baseline = data.policies.filter((policy) => policy.kind === 'baseline');
            const cards = (list: readonly PolicyRecord[]) => (
              <div className="grid-cards">
                {list.map((policy) => (
                  <PolicyCard
                    key={policy.policyId}
                    policy={policy}
                    variants={variantList}
                    onOpen={() => setOpen(policy)}
                  />
                ))}
              </div>
            );
            return (
              <div className="stack-loose">
                {own.length === 0 ? (
                  <EmptyState title="No rule of your own yet">
                    Write a rule in one sentence. It is drafted, checked against the pack's ceiling and
                    replayed against your past runs before you confirm it.
                  </EmptyState>
                ) : (
                  cards(own)
                )}
                <details className="more">
                  <summary>
                    {baseline.length} baseline rules every workspace has, and nobody can switch off
                  </summary>
                  {cards(baseline)}
                </details>
              </div>
            );
          }}
        </Async>
      </section>

      <PolicyDrawer policy={open} variants={variantList} onClose={() => setOpen(undefined)} manage />
      <CustomRuleDrawer open={writing} tools={tools.data?.tools ?? []} onClose={() => setWriting(false)} />
    </Page>
  );
}
