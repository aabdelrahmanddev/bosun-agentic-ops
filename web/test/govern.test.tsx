import {
  type AssuranceLabel,
  AssuranceLabelSchema,
  McpToolNameSchema,
  type PolicyVariant,
  UserIdSchema,
} from '@bosun/contracts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { Route, Routes } from 'react-router';
import { describe, expect, it } from 'vitest';
import { DescribeScreen } from '../src/screens/describe/DescribeScreen.tsx';
import { EnforcementModes } from '../src/screens/govern/GovernScreen.tsx';
import { nextActivation, variantMismatch, variantMismatchWords } from '../src/screens/govern/plain.ts';
import { reportShownRef, VariantPicker } from '../src/screens/govern/VariantPicker.tsx';
import { ASSURANCE_WORDS, AssuranceStamp } from '../src/ui/Stamp.tsx';
import { fixtureWorkspace } from './fixtureClock.ts';
import { recordingTransport, renderWithServices } from './harness.tsx';

/** The pack's variants and selections as the fixtures answer them, and a transport that records what is sent. */
async function packOffer(assurance?: AssuranceLabel) {
  const workspace = fixtureWorkspace();
  const offer = await workspace.api.call('listPolicyVariants');
  const variants: PolicyVariant[] = offer.variants.map((variant) =>
    assurance === undefined ? variant : { ...variant, assurance },
  );
  const first = variants[0];
  if (first === undefined) {
    throw new Error('The fixtures hold no policy variant.');
  }
  const report = await workspace.api.call('getVariantReport', { params: { variantId: first.variantId } });
  const me = await workspace.api.call('me');
  const recording = recordingTransport({
    me,
    getVariantReport: report,
    resolveUsers: { users: [] },
    selectPolicyVariant: {
      selection: offer.selections[0],
      policy: (await workspace.api.call('listPolicies', { query: { kind: 'variant' } })).policies[0],
      staleVersions: offer.staleVersions,
    },
  });
  return {
    variants,
    selections: offer.selections,
    staleVersions: offer.staleVersions ?? [],
    first,
    report,
    ...recording,
  };
}

const LABELS = AssuranceLabelSchema.options;

describe('the assurance labels', () => {
  it('say what each label claims, and only the verified label says Verified', () => {
    for (const label of LABELS) {
      const view = render(<AssuranceStamp label={label} />);
      const text = view.container.textContent ?? '';
      expect(text).toBe(ASSURANCE_WORDS[label]);
      expect(text.startsWith('Verified')).toBe(label === 'verified');
      view.unmount();
    }
    expect(ASSURANCE_WORDS.tested).toBe('Tested, not verified');
    expect(ASSURANCE_WORDS.analysed).toBe('Analysed, not proven');
  });

  it('are styled apart, each with its own class', () => {
    const classes = LABELS.map((label) => {
      const view = render(<AssuranceStamp label={label} />);
      const name = view.container.firstElementChild?.className ?? '';
      view.unmount();
      return name;
    });
    expect(new Set(classes).size).toBe(LABELS.length);
  });
});

describe('the pack variants on the Govern screen', () => {
  it('show the label the data carries: tested variants are never stamped Verified', async () => {
    const { variants, selections, transport } = await packOffer();
    expect(variants.every((variant) => variant.assurance === 'tested')).toBe(true);
    renderWithServices(<VariantPicker variants={variants} selections={selections} />, transport);

    expect(screen.getAllByText('Tested, not verified')).toHaveLength(variants.length);
    expect(screen.queryByText('Verified')).toBeNull();
  });

  it('stamp a variant Verified once its label is verified', async () => {
    const { variants, selections, transport } = await packOffer('verified');
    renderWithServices(<VariantPicker variants={variants} selections={selections} />, transport);
    expect(screen.getAllByText('Verified')).toHaveLength(variants.length);
  });

  it('show the variant report, sample sessions labelled, before a variant can be selected', async () => {
    const { variants, selections, first, report, transport, requests } = await packOffer();
    const unselected = variants.find(
      (variant) => !selections.some((selection) => selection.variantId === variant.variantId),
    );
    if (unselected === undefined || unselected.variantId !== first.variantId) {
      throw new Error('The first fixture variant is expected to be unselected.');
    }
    renderWithServices(<VariantPicker variants={variants} selections={selections} />, transport);

    const card = screen.getByRole('heading', { name: first.title }).closest('section');
    if (card === null) {
      throw new Error('The variant has no card.');
    }
    fireEvent.click(within(card).getByRole('button', { name: 'Review and select' }));
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByText(/verification has not run on this pack/)).toBeTruthy();
    expect(report.replay.source).toBe('pack_fixtures');
    expect(within(dialog).getByText("Replayed against the pack's sample sessions")).toBeTruthy();
    expect(within(dialog).getAllByText('Sample')).toHaveLength(report.replay.sessions.length);
    // The selection enforces on test only; prod takes it only with a version compiled under it (D-033).
    expect(
      within(dialog).getByText(
        /enforces on test at once, and only on test\. Prod takes it only with a workflow version compiled\s+under it/,
      ),
    ).toBeTruthy();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Select this limit' }));
    await waitFor(() =>
      expect(requests.filter((request) => request.route === 'selectPolicyVariant')).toHaveLength(1),
    );
    const sent = requests.find((request) => request.route === 'selectPolicyVariant');
    // No verification report exists, so the report on screen (the variant report) is what is recorded.
    expect(sent?.body).toMatchObject({ variantId: first.variantId, reportShownRef: first.replayReportRef });
    expect(reportShownRef(first, report)).toBe(first.replayReportRef);
  });
});

describe('live versions compiled under an earlier limit (D-033)', () => {
  /** The workspace's own pack offer, rendered against the fixtures, which answer every route. */
  async function renderOffer(workspace = fixtureWorkspace()) {
    const offer = await workspace.api.call('listPolicyVariants');
    renderWithServices(
      <VariantPicker
        variants={offer.variants}
        selections={offer.selections}
        staleVersions={offer.staleVersions}
      />,
      workspace.transport,
    );
    return offer;
  }

  const PROMOTE_2 = 'Open manifest-discrepancy@2 to promote it';

  it('say the limit does not hold back the version live in test once it is compiled under the selection', async () => {
    const { staleVersions } = await renderOffer();
    expect(staleVersions).toHaveLength(1);
    expect(screen.getByText('Still running under an earlier limit:')).toBeTruthy();
    const link = screen.getByRole('link', { name: 'manifest-discrepancy@1' });
    expect(link.getAttribute('href')).toBe('/describe/manifest-discrepancy');
    const promote = await screen.findByRole('link', { name: PROMOTE_2 }, { timeout: 5000 });
    expect(promote.getAttribute('href')).toBe('/describe/manifest-discrepancy?version=2');
    // The variant step only: the promotion's other gates (evaluation, author, tools) are not promised.
    expect(link.closest('li')?.textContent).toBe(
      "manifest-discrepancy@1 in prod (compiled under Fees up to €1,000 per run). manifest-discrepancy@2, live in test, is already compiled under Fees up to €500 per run, so this limit does not hold it back from prod; the promotion's other checks still apply. Open manifest-discrepancy@2 to promote it.",
    );
    expect(screen.queryByText(/Compile a new version/)).toBeNull();
    expect(screen.queryByText(/variant_run_fee_limit/)).toBeNull();
  });

  it('link to the version live in test itself, so a newer draft does not hide it', async () => {
    const workspace = fixtureWorkspace();
    // Someone saves a change: @3 is a draft and the latest version, while @2 stays live in test.
    const two = await workspace.api.call('getWorkflowVersion', {
      params: { name: 'manifest-discrepancy', version: 2 },
    });
    const created = await workspace.api.call('createWorkflow', { body: two.draft });
    expect(created.version).toMatchObject({ version: 3, stage: 'draft' });
    const offer = await workspace.api.call('listPolicyVariants');
    renderWithServices(
      <Routes>
        <Route
          path="/govern"
          element={
            <VariantPicker
              variants={offer.variants}
              selections={offer.selections}
              staleVersions={offer.staleVersions}
            />
          }
        />
        <Route path="/describe/:name" element={<DescribeScreen />} />
      </Routes>,
      workspace.transport,
      '/govern',
    );
    fireEvent.click(await screen.findByRole('link', { name: PROMOTE_2 }, { timeout: 5000 }));
    // Describe shows @2, says which is the latest, and offers what @2 can do.
    expect(await screen.findByText('Version 2 · Live in test', {}, { timeout: 5000 })).toBeTruthy();
    expect(
      screen.getByText(/This is version 2 of manifest-discrepancy; the latest is version 3\./),
    ).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the latest version' }).getAttribute('href')).toBe(
      '/describe/manifest-discrepancy',
    );
    fireEvent.click(screen.getByRole('button', { name: 'Promote to prod' }));
    await waitFor(async () => {
      const { workflow } = await workspace.api.call('getWorkflow', {
        params: { name: 'manifest-discrepancy' },
      });
      expect(workflow.live).toMatchObject({ test: 2, prod: 2 });
    });
    fireEvent.click(screen.getByRole('link', { name: 'Open the latest version' }));
    expect(await screen.findByText('Version 3 · Draft', {}, { timeout: 5000 })).toBeTruthy();
    expect(screen.queryByText(/the latest is version/)).toBeNull();
  });

  it('say to compile a new version when the version live in test is behind the selection too', async () => {
    const workspace = fixtureWorkspace();
    // €250 leaves both behind: @1 in prod (€1,000) and @2 in test (€500).
    await workspace.api.call('selectPolicyVariant', {
      body: {
        tool: 'tms___postCharge',
        variantId: 'variant_run_fee_limit_25000',
        reportShownRef: '/api/policies/variants/variant_run_fee_limit_25000/report',
      },
    });
    const { staleVersions } = await renderOffer(workspace);
    expect(staleVersions?.map((entry) => `${entry.version}:${entry.environment}`)).toEqual([
      '2:test',
      '1:prod',
    ]);
    const prod = screen.getByRole('link', { name: 'manifest-discrepancy@1' }).closest('li');
    await waitFor(() =>
      expect(prod?.textContent).toBe(
        'manifest-discrepancy@1 in prod (compiled under Fees up to €1,000 per run). Compile a new version to bring it in line.',
      ),
    );
    expect(screen.getAllByText(/Compile a new version to bring it in line\./)).toHaveLength(2);
    expect(screen.queryByRole('link', { name: PROMOTE_2 })).toBeNull();
  });

  const COMPILE_1 =
    'manifest-discrepancy@1 in prod (compiled under Fees up to €1,000 per run). Compile a new version to bring it in line.';

  it('say to compile when the workflow could not be read', async () => {
    const { variants, selections, staleVersions, transport, requests } = await packOffer();
    renderWithServices(
      <VariantPicker variants={variants} selections={selections} staleVersions={staleVersions} />,
      transport,
    );
    const link = screen.getByRole('link', { name: 'manifest-discrepancy@1' });
    await waitFor(() => expect(link.closest('li')?.textContent).toBe(COMPILE_1));
    expect(requests.map((request) => request.route)).toContain('getWorkflow');
    expect(requests.map((request) => request.route)).not.toContain('getBundle');
    expect(screen.queryByRole('link', { name: PROMOTE_2 })).toBeNull();
  });

  it('say to compile when what the version live in test was compiled under cannot be read', async () => {
    const workspace = fixtureWorkspace();
    const offer = await workspace.api.call('listPolicyVariants');
    const read = await workspace.api.call('getWorkflow', { params: { name: 'manifest-discrepancy' } });
    expect(read.workflow.live.test).toBe(2);
    // The workflow reads, with @2 live in test; its bundle does not (the transport has no answer for it).
    const { transport, requests } = recordingTransport({
      me: await workspace.api.call('me'),
      resolveUsers: { users: [] },
      getWorkflow: read,
    });
    renderWithServices(
      <VariantPicker
        variants={offer.variants}
        selections={offer.selections}
        staleVersions={offer.staleVersions}
      />,
      transport,
    );
    const link = screen.getByRole('link', { name: 'manifest-discrepancy@1' });
    await waitFor(() => expect(link.closest('li')?.textContent).toBe(COMPILE_1));
    const bundle = requests.find((request) => request.route === 'getBundle');
    expect(bundle?.path).toContain('/manifest-discrepancy/');
    expect(String(bundle?.params.version)).toBe('2');
    expect(screen.queryByRole('link', { name: PROMOTE_2 })).toBeNull();
  });

  it('say to compile when the version live in test is behind the selection for another tool', async () => {
    const workspace = fixtureWorkspace();
    const offer = await workspace.api.call('listPolicyVariants');
    const prod = offer.staleVersions?.[0];
    if (prod === undefined) {
      throw new Error('The fixtures hold no stale version.');
    }
    const read = await workspace.api.call('getWorkflow', { params: { name: 'manifest-discrepancy' } });
    expect(read.workflow.live).toMatchObject({ test: 2, prod: 1 });
    const { bundle } = await workspace.api.call('getBundle', {
      params: { name: 'manifest-discrepancy', version: 2 },
    });
    // A second variant group: @2 in test carries the selected fee limit, but an old option of a weight limit.
    expect(bundle.policyCandidates.map((policy) => policy.name)).toContain(prod.selectedVariant);
    const weight = {
      ...prod,
      version: 2,
      environment: 'test' as const,
      tool: McpToolNameSchema.parse('tms___correctWeight'),
      compiledVariant: 'variant_weight_change_20',
      selectedVariant: 'variant_weight_change_10',
    };
    const answered = recordingTransport({
      me: await workspace.api.call('me'),
      resolveUsers: { users: [] },
      getWorkflow: read,
      getBundle: { bundle },
    });
    renderWithServices(
      <VariantPicker
        variants={offer.variants}
        selections={offer.selections}
        staleVersions={[weight, prod]}
      />,
      answered.transport,
    );
    const prodLine = screen.getByRole('link', { name: 'manifest-discrepancy@1' }).closest('li');
    await waitFor(() => expect(prodLine?.textContent).toBe(COMPILE_1));
    expect(screen.getAllByText(/Compile a new version to bring it in line\./)).toHaveLength(2);
    expect(screen.queryByRole('link', { name: PROMOTE_2 })).toBeNull();
  });

  it('say nothing while every live version matches the selection', async () => {
    const { variants, selections, transport } = await packOffer();
    renderWithServices(
      <VariantPicker variants={variants} selections={selections} staleVersions={[]} />,
      transport,
    );
    expect(screen.queryByText('Still running under an earlier limit:')).toBeNull();
  });

  it('are named right after a selection, from what the selection answered', async () => {
    const { variants, selections, staleVersions, first, transport } = await packOffer();
    renderWithServices(
      <VariantPicker variants={variants} selections={selections} staleVersions={[]} />,
      transport,
    );
    expect(staleVersions.length).toBeGreaterThan(0);
    const card = screen.getByRole('heading', { name: first.title }).closest('section');
    if (card === null) {
      throw new Error('The variant has no card.');
    }
    fireEvent.click(within(card).getByRole('button', { name: 'Review and select' }));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/verification has not run on this pack/);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Select this limit' }));
    expect(await screen.findByText('Still running under an earlier limit:')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'manifest-discrepancy@1' })).toBeTruthy();
  });
});

describe('a promotion or rollback refused by the variant gate (D-033)', () => {
  it('reads with the titles of both limits, for a promotion and for a rollback', async () => {
    const { api } = fixtureWorkspace();
    const { variants } = await api.call('listPolicyVariants');
    // The live test version was compiled under €500; choosing €250 leaves it behind.
    await api.call('selectPolicyVariant', {
      body: {
        tool: 'tms___postCharge',
        variantId: 'variant_run_fee_limit_25000',
        reportShownRef: '/api/policies/variants/variant_run_fee_limit_25000/report',
      },
    });
    const promotion = await api
      .call('promoteWorkflowVersion', {
        params: { name: 'manifest-discrepancy', version: 2 },
        body: { to: 'prod' },
      })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    const refused = variantMismatch(promotion);
    expect(refused?.required.source).toBe('selected');
    expect(refused === undefined ? undefined : variantMismatchWords(refused, variants)).toBe(
      'This version was compiled under ‘Fees up to €500 per run’; the selection is now ‘Fees up to €250 per run’. Compile a new version first.',
    );

    // Back to €500: @2 reaches prod, and prod enforces its limit; rolling back to @1 (€1,000) is refused.
    await api.call('selectPolicyVariant', {
      body: {
        tool: 'tms___postCharge',
        variantId: 'variant_run_fee_limit_50000',
        reportShownRef: '/api/policies/variants/variant_run_fee_limit_50000/report',
      },
    });
    await api.call('promoteWorkflowVersion', {
      params: { name: 'manifest-discrepancy', version: 2 },
      body: { to: 'prod' },
    });
    const { staleVersions } = await api.call('listPolicyVariants');
    expect(staleVersions).toEqual([]);
    const rollback = await api
      .call('rollbackWorkflow', { params: { name: 'manifest-discrepancy' }, body: { environment: 'prod' } })
      .then(
        () => undefined,
        (error: unknown) => error,
      );
    const back = variantMismatch(rollback);
    expect(back?.required.source).toBe('enforced');
    expect(back === undefined ? undefined : variantMismatchWords(back, variants)).toBe(
      'This version was compiled under ‘Fees up to €1,000 per run’; prod enforces ‘Fees up to €500 per run’. Roll back only to a version compiled under it, or promote a new one.',
    );
  });

  it('is shown on Describe in those words when Promote to prod is refused', async () => {
    const workspace = fixtureWorkspace();
    await workspace.api.call('selectPolicyVariant', {
      body: {
        tool: 'tms___postCharge',
        variantId: 'variant_run_fee_limit_25000',
        reportShownRef: '/api/policies/variants/variant_run_fee_limit_25000/report',
      },
    });
    renderWithServices(<DescribeScreen />, workspace.transport, '/describe/manifest-discrepancy');
    fireEvent.click(await screen.findByRole('button', { name: 'Promote to prod' }, { timeout: 5000 }));
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain('The version was not promoted.');
    expect(
      await within(alert).findByText(
        'This version was compiled under ‘Fees up to €500 per run’; the selection is now ‘Fees up to €250 per run’. Compile a new version first.',
      ),
    ).toBeTruthy();
  });
});

describe('the soak of a custom rule', () => {
  it('goes log-only, then enforce, on test before prod, and stops when it enforces everywhere', async () => {
    const workspace = fixtureWorkspace();
    const { pipeline } = await workspace.api.call('draftCustomPolicy', {
      body: { sentence: 'Never lower a weight without an approval.', tools: ['tms___correctWeight'] },
    });
    workspace.advance(10_000);
    const { policy } = await workspace.api.call('confirmCustomPolicy', {
      params: { pipelineId: pipeline.pipelineId },
      body: { policyReadingConfirmed: true, propertyReadingConfirmed: true },
    });
    if (policy === undefined) {
      throw new Error('The confirmed rule has no policy.');
    }
    const steps: string[] = [];
    let current = policy;
    for (let step = nextActivation(current); step !== undefined; step = nextActivation(current)) {
      steps.push(`${step.environment}:${step.mode}`);
      current = (
        await workspace.api.call('setPolicyActivation', {
          params: { policyId: current.policyId },
          body: { environment: step.environment, mode: step.mode },
        })
      ).policy;
    }
    expect(steps).toEqual(['test:ENFORCE', 'prod:LOG_ONLY', 'prod:ENFORCE']);
  });

  it('offers no activation for a pack or baseline policy', async () => {
    const { policies } = await fixtureWorkspace().api.call('listPolicies');
    expect(policies.filter((policy) => policy.kind !== 'custom').map(nextActivation)).not.toContain(
      expect.anything(),
    );
  });
});

describe('the enforcement modes on the Govern screen', () => {
  const sam = 'a1d0c6e8-3f0b-4d0c-8c49-b6c1b1c1d2e3';

  it('show who set a mode and when while the gateway agrees with it', async () => {
    const { transport } = recordingTransport({
      resolveUsers: { users: [{ userId: sam, displayName: 'Sam Whitaker' }] },
    });
    renderWithServices(
      <EnforcementModes
        environments={[
          {
            environment: 'test',
            mode: 'ENFORCE',
            recordedMode: 'ENFORCE',
            updatedAt: '2026-12-11T09:00:00.000Z',
            updatedBy: UserIdSchema.parse(sam),
          },
        ]}
      />,
      transport,
    );
    expect(await screen.findByText(/set by Sam Whitaker/)).toBeTruthy();
    expect(screen.queryByText(/Last set in Bosun/)).toBeNull();
  });

  it('show the drift when a deploy reset the gateway to enforcing, with who set logging only and when', async () => {
    const { transport } = recordingTransport({
      resolveUsers: { users: [{ userId: sam, displayName: 'Sam Whitaker' }] },
    });
    renderWithServices(
      <EnforcementModes
        environments={[
          {
            environment: 'test',
            mode: 'ENFORCE',
            recordedMode: 'LOG_ONLY',
            recordedAt: '2026-12-12T15:30:00.000Z',
            recordedBy: UserIdSchema.parse(sam),
          },
        ]}
      />,
      transport,
    );
    expect(screen.getByText('Enforcing')).toBeTruthy();
    expect(
      screen.getByText('The gateway on test enforces, but logging only was last set here.'),
    ).toBeTruthy();
    expect(await screen.findByText(/Last set in Bosun: logging only, by Sam Whitaker on /)).toBeTruthy();
    // While they disagree, the gateway's mode is credited to nobody.
    expect(screen.queryByText(/set by Sam Whitaker/)).toBeNull();
    expect(screen.getByText(/never turns enforcement off/)).toBeTruthy();
    // The gateway enforces: no "logging only" warning about calls succeeding.
    expect(screen.queryByText(/every call succeeds there/)).toBeNull();
  });

  it('read who set the recorded mode only from recordedBy, never from updatedBy', () => {
    const { transport } = recordingTransport({});
    renderWithServices(
      <EnforcementModes
        environments={[
          {
            environment: 'test',
            mode: 'ENFORCE',
            recordedMode: 'LOG_ONLY',
            updatedAt: '2026-12-12T15:30:00.000Z',
            updatedBy: UserIdSchema.parse(sam),
          },
        ]}
      />,
      transport,
    );
    expect(screen.getByText(/Last set in Bosun: logging only\. A/)).toBeTruthy();
  });

  it('say a drift away from enforcing was not a deploy', () => {
    const { transport } = recordingTransport({});
    renderWithServices(
      <EnforcementModes
        environments={[{ environment: 'prod', mode: 'LOG_ONLY', recordedMode: 'ENFORCE' }]}
      />,
      transport,
    );
    expect(screen.getByText('The gateway on prod only logs, but enforcing was last set here.')).toBeTruthy();
    expect(screen.getByText(/A deploy cannot cause this/)).toBeTruthy();
  });
});
