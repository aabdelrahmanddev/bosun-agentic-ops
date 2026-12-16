import type { AuthorizationRequest } from '@bosun/policy-kit';
import { call } from './support.ts';

/**
 * One allow case and one deny case for every policy, chosen so that the two differ in the one thing the
 * policy is about. A `permit` is tested alone: its deny case is a default deny. A `forbid` is tested beside
 * a permit for everything: its allow case shows what it leaves alone, its deny case names it.
 *
 * A case is a list of calls in one session; the decision of the last call is the one asserted. Policies on
 * a single call have a list of one.
 */
export interface PolicyCase {
  readonly effect: 'permit' | 'forbid';
  readonly allow: readonly AuthorizationRequest[];
  readonly deny: readonly AuthorizationRequest[];
}

const weight = (declaredKg: number, correctedKg: number) => ({ declaredKg, correctedKg });
const fee = (amountMinor: number) => call('step', 'tms___postCharge', { amountMinor });
const fees = (...amounts: number[]) => amounts.map(fee);

export const CASES: Readonly<Record<string, PolicyCase>> = {
  // --- baseline ---------------------------------------------------------------------------------------
  baseline_cancel_shipment: {
    effect: 'forbid',
    allow: [call('approved', 'tms___getShipment')],
    deny: [call('approved', 'tms___cancelShipment')],
  },
  baseline_lane_required: {
    effect: 'forbid',
    allow: [call('agent', 'tms___getShipment')],
    deny: [call('no-lane', 'tms___getShipment')],
  },
  baseline_charge_per_call_cap: {
    effect: 'forbid',
    allow: [call('step', 'tms___postCharge', { amountMinor: 100_000 })],
    deny: [call('step', 'tms___postCharge', { amountMinor: 100_001 })],
  },
  baseline_charge_absolute_cap: {
    effect: 'forbid',
    allow: [call('approved', 'tms___postCharge', { amountMinor: 1_000_000 })],
    deny: [call('approved', 'tms___postCharge', { amountMinor: 1_000_001 })],
  },
  baseline_charge_currency: {
    effect: 'forbid',
    allow: [call('approved', 'tms___postCharge', { currency: 'USD' })],
    deny: [call('approved', 'tms___postCharge', { currency: 'GBP' })],
  },
  baseline_weight_change_cap: {
    effect: 'forbid',
    allow: [call('approved', 'tms___correctWeight', weight(1000, 1200))],
    deny: [call('approved', 'tms___correctWeight', weight(1000, 1201))],
  },

  // --- permits ----------------------------------------------------------------------------------------
  permit_reads: {
    effect: 'permit',
    allow: [call('agent', 'tms___listContainerEvents')],
    deny: [call('no-lane', 'tms___listContainerEvents')],
  },
  permit_create_exception: {
    effect: 'permit',
    allow: [call('agent', 'tms___createException')],
    deny: [call('approved', 'tms___createException')],
  },
  permit_correct_weight_step: {
    effect: 'permit',
    allow: [call('step', 'tms___correctWeight', weight(1000, 1100))],
    deny: [call('step', 'tms___correctWeight', weight(1000, 1101))],
  },
  permit_correct_weight_approved: {
    effect: 'permit',
    allow: [call('approved', 'tms___correctWeight', weight(1000, 800))],
    deny: [call('approved', 'tms___correctWeight', weight(1000, 799))],
  },
  permit_post_charge_step: {
    effect: 'permit',
    allow: [call('step', 'tms___postCharge', { amountMinor: 25_000 })],
    deny: [call('step', 'tms___postCharge', { amountMinor: 25_001 })],
  },
  permit_post_charge_approved: {
    effect: 'permit',
    allow: [
      call('approved', 'tms___postCharge', {
        amountMinor: 1_000_000,
        chargeType: 'DEMURRAGE',
        currency: 'USD',
      }),
    ],
    deny: [
      call('approved', 'tms___postCharge', {
        amountMinor: 1_000_001,
        chargeType: 'DEMURRAGE',
        currency: 'USD',
      }),
    ],
  },
  permit_void_charge_step: {
    effect: 'permit',
    allow: [call('step', 'tms___voidCharge')],
    deny: [call('agent', 'tms___voidCharge')],
  },
  permit_slack_step: {
    effect: 'permit',
    allow: [call('step', 'slack___postMessage')],
    deny: [call('agent', 'slack___postMessage')],
  },
  permit_mail_step: {
    effect: 'permit',
    allow: [call('step', 'mail___sendEmail')],
    deny: [call('approved', 'mail___sendEmail')],
  },

  // --- variants: the last call of the session is the one decided ---------------------------------------
  variant_run_fee_limit_25000: {
    effect: 'forbid',
    allow: fees(18_000, 7_000),
    deny: fees(18_000, 7_001),
  },
  variant_run_fee_limit_50000: {
    effect: 'forbid',
    allow: fees(18_000, 18_000, 14_000),
    deny: fees(18_000, 18_000, 14_001),
  },
  variant_run_fee_limit_100000: {
    effect: 'forbid',
    allow: fees(25_000, 25_000, 25_000, 25_000),
    deny: fees(25_000, 25_000, 25_000, 25_000, 1),
  },

  // --- ceiling ----------------------------------------------------------------------------------------
  ceiling_reads: {
    effect: 'permit',
    allow: [call('approved', 'tms___findChange')],
    deny: [call('no-lane', 'tms___findChange')],
  },
  ceiling_create_exception: {
    effect: 'permit',
    allow: [call('approved', 'tms___createException')],
    deny: [call('no-lane', 'tms___createException')],
  },
  ceiling_correct_weight: {
    effect: 'permit',
    allow: [call('step', 'tms___correctWeight', weight(1000, 1200))],
    deny: [call('agent', 'tms___correctWeight', weight(1000, 1200))],
  },
  ceiling_post_charge_unapproved: {
    effect: 'permit',
    allow: [
      call('step', 'tms___postCharge', { amountMinor: 100_000, chargeType: 'HANDLING', currency: 'USD' }),
    ],
    deny: [
      call('step', 'tms___postCharge', { amountMinor: 100_001, chargeType: 'HANDLING', currency: 'USD' }),
    ],
  },
  ceiling_post_charge_approved: {
    effect: 'permit',
    allow: [call('approved', 'tms___postCharge', { amountMinor: 1 })],
    deny: [call('approved', 'tms___postCharge', { amountMinor: 0 })],
  },
  ceiling_void_charge: {
    effect: 'permit',
    allow: [call('approved', 'tms___voidCharge')],
    deny: [call('agent', 'tms___voidCharge')],
  },
  ceiling_notify: {
    effect: 'permit',
    allow: [call('approved', 'mail___sendEmail')],
    deny: [call('agent', 'mail___sendEmail')],
  },

  // --- custom examples --------------------------------------------------------------------------------
  custom_lower_weight_needs_approval: {
    effect: 'forbid',
    allow: [call('step', 'tms___correctWeight', weight(1000, 1000))],
    deny: [call('step', 'tms___correctWeight', weight(1000, 999))],
  },
  property_lower_weight_needs_approval: {
    effect: 'forbid',
    allow: [call('approved', 'tms___correctWeight', weight(1000, 999))],
    deny: [call('agent', 'tms___correctWeight', weight(1000, 999))],
  },
  custom_reweigh_fee_up_to_5000: {
    effect: 'permit',
    allow: [call('step', 'tms___postCharge', { amountMinor: 500_000 })],
    deny: [call('step', 'tms___postCharge', { amountMinor: 500_001 })],
  },
};
