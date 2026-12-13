import { z } from 'zod';

/** ISO 4217 alphabetic code. */
export const CurrencyCodeSchema = z.string().regex(/^[A-Z]{3}$/, 'expected an ISO 4217 code such as EUR');
export type CurrencyCode = z.infer<typeof CurrencyCodeSchema>;

/**
 * An amount of money: an integer number of minor units (cents) and a currency. Never a float (TD-20): the
 * policy engine rounds decimals and rejects exponent notation, and integers avoid both.
 */
export const MoneySchema = z.strictObject({
  /** Minor units of `currency`: 18000 with EUR is €180.00. May be negative for a credit. */
  amountMinor: z.int(),
  currency: CurrencyCodeSchema,
});
export type Money = z.infer<typeof MoneySchema>;

/**
 * Cost of platform usage (model tokens, tool calls) in millionths of a US dollar. A single model call costs
 * fractions of a cent, so cents would round most calls to zero.
 */
export const MicroUsdSchema = z.int().nonnegative();
export type MicroUsd = z.infer<typeof MicroUsdSchema>;

/** A budget in whole US cents, as written in a Workflow Spec. */
export const UsdCentsSchema = z.int().positive();
export type UsdCents = z.infer<typeof UsdCentsSchema>;

/** Micro-USD in one US cent, for comparing a run's cost with its budget. */
export const MICRO_USD_PER_CENT = 10_000;
