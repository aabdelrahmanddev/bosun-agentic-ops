import {
  type AssuranceLabel,
  AssuranceLabelSchema,
  type PolicyVariant,
  UserIdSchema,
} from '@bosun/contracts';
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { EnforcementModes } from '../src/screens/govern/GovernScreen.tsx';
import { nextActivation } from '../src/screens/govern/plain.ts';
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
    },
  });
  return { variants, selections: offer.selections, first, report, ...recording };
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
    // The selection enforces on test only; prod takes it at its next promotion.
    expect(
      within(dialog).getByText(
        /enforces on test at once, and only on test\. Prod takes it when a workflow version is next promoted to prod/,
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
