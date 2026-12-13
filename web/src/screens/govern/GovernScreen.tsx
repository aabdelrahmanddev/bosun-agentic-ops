import type { PolicyRecord } from '@bosun/contracts';
import { useState } from 'react';
import { useRoute } from '../../api/hooks.ts';
import { useServices } from '../../app/services.ts';
import { Button } from '../../ui/Button.tsx';
import { Page } from '../../ui/Page.tsx';
import { Async, EmptyState, Skeleton } from '../../ui/States.tsx';
import { CustomRuleDrawer } from './CustomRule.tsx';
import { PolicyCard, PolicyDrawer } from './PolicyCard.tsx';
import { VariantPicker } from './VariantPicker.tsx';

export function GovernScreen() {
  const { environment } = useServices();
  const policies = useRoute('listPolicies', {});
  const variants = useRoute('listPolicyVariants', {});
  const tools = useRoute('listTools', { query: { environment } });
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
              <VariantPicker variants={data.variants} selections={data.selections} />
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

      <PolicyDrawer policy={open} variants={variantList} onClose={() => setOpen(undefined)} />
      <CustomRuleDrawer open={writing} tools={tools.data?.tools ?? []} onClose={() => setWriting(false)} />
    </Page>
  );
}
