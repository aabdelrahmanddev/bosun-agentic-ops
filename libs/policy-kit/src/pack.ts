import { z } from 'zod';
import type { InputValue } from './types.ts';

/**
 * The on-disk formats a pack and its replay fixtures use. They are parsed here, without I/O, so that the
 * package that reads a pack from a folder and the service that reads one from the registry agree on the
 * format.
 */

const PolicyIdSchema = z
  .string()
  .regex(
    /^[A-Za-z][A-Za-z0-9_]{0,47}$/,
    'letters, digits and underscores, starting with a letter, at most 48',
  );

export const PolicyLanguageSchema = z.enum(['cedar', 'dogwood']);
export const PolicyKindSchema = z.enum(['baseline', 'permit', 'variant', 'ceiling', 'custom', 'property']);
export const PolicyLabelSchema = z.enum(['verified', 'proven_per_call', 'analysed', 'tested']);

/**
 * Whether a verification tool has been run on a policy. `not_run` is the only honest value until a report
 * exists at the pack's `verification.reportPath`.
 */
export const VerificationStatusSchema = z.enum([
  'not_run',
  'verified',
  'verified_with_assumptions',
  'not_verified',
]);

export const PackPolicyEntrySchema = z.strictObject({
  id: PolicyIdSchema,
  /** Path of the policy file, relative to the pack folder. */
  file: z.string().regex(/^[a-z0-9-]+\/[a-z0-9.-]+\.cedar$/),
  kind: PolicyKindSchema.exclude(['custom', 'property']),
  language: PolicyLanguageSchema,
  /** Short name shown in lists. */
  title: z.string().min(1).max(200),
  label: PolicyLabelSchema,
  verification: z.strictObject({ status: VerificationStatusSchema }),
});
export type PackPolicyEntry = z.infer<typeof PackPolicyEntrySchema>;

/** A limit the tenant selects: exactly one option of the group is in force. */
export const VariantGroupSchema = z.strictObject({
  id: PolicyIdSchema,
  title: z.string().min(1).max(200),
  /** The tool the limit is about. */
  tool: z.string().min(1),
  options: z.array(PolicyIdSchema).min(1),
  /** In force when the tenant has not chosen. */
  default: PolicyIdSchema,
});
export type VariantGroup = z.infer<typeof VariantGroupSchema>;

export const PackManifestSchema = z
  .strictObject({
    name: z.string().min(1).max(60),
    version: z.string().regex(/^\d+\.\d+\.\d+$/),
    description: z.string().min(1),
    /** The template placeholders every policy file may use. */
    placeholders: z.array(z.string().min(1)),
    /** The gateway's tool list (`tools/list` shape), relative to the pack folder. */
    toolSchema: z.string().min(1),
    verification: z.strictObject({
      tool: z.string().min(1),
      status: VerificationStatusSchema,
      /** Where the verification report is stored once the tool has been run, relative to the pack folder. */
      reportPath: z.string().min(1),
      blockedBy: z.string().min(1).optional(),
      note: z.string().min(1),
    }),
    policies: z.array(PackPolicyEntrySchema).min(1),
    variantGroups: z.array(VariantGroupSchema),
  })
  .superRefine((manifest, ctx) => {
    const byId = new Map<string, PackPolicyEntry>();
    manifest.policies.forEach((policy, index) => {
      if (byId.has(policy.id)) {
        ctx.addIssue({ code: 'custom', path: ['policies', index, 'id'], message: 'duplicate policy id' });
      }
      byId.set(policy.id, policy);
      // A label is a claim to the tenant. "Verified" may be made only where a verification run is recorded.
      if (policy.label === 'verified' && policy.verification.status !== 'verified') {
        ctx.addIssue({
          code: 'custom',
          path: ['policies', index, 'label'],
          message: 'the label "verified" needs verification.status "verified"',
        });
      }
      if (policy.verification.status !== 'not_run' && manifest.verification.status === 'not_run') {
        ctx.addIssue({
          code: 'custom',
          path: ['policies', index, 'verification'],
          message: 'a policy cannot have a verification result while the pack says verification was not run',
        });
      }
    });
    const grouped = new Set<string>();
    manifest.variantGroups.forEach((group, index) => {
      for (const option of group.options) {
        if (byId.get(option)?.kind !== 'variant') {
          ctx.addIssue({
            code: 'custom',
            path: ['variantGroups', index, 'options'],
            message: `"${option}" is not a policy of kind "variant"`,
          });
        }
        if (grouped.has(option)) {
          ctx.addIssue({
            code: 'custom',
            path: ['variantGroups', index, 'options'],
            message: `"${option}" is in more than one group`,
          });
        }
        grouped.add(option);
      }
      if (!group.options.includes(group.default)) {
        ctx.addIssue({
          code: 'custom',
          path: ['variantGroups', index, 'default'],
          message: 'the default must be one of the options',
        });
      }
    });
    for (const [index, policy] of manifest.policies.entries()) {
      if (policy.kind === 'variant' && !grouped.has(policy.id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['policies', index],
          message: 'a variant must belong to a variant group',
        });
      }
    }
  });
export type PackManifest = z.infer<typeof PackManifestSchema>;

/**
 * A tenant-written rule kept as a worked example: the sentence, the policy drafted from it and, where there
 * is one, the property drafted separately from the same sentence.
 */
export const CustomExampleSchema = z.strictObject({
  id: PolicyIdSchema,
  sentence: z.string().min(1),
  /** The policy file, relative to the examples folder. */
  policy: z.string().regex(/^[a-z0-9.-]+\.cedar$/),
  property: z.strictObject({ id: PolicyIdSchema, file: z.string().regex(/^[a-z0-9.-]+\.cedar$/) }).optional(),
  language: PolicyLanguageSchema,
  /** Never `verified` or `proven_per_call`: neither Greenlight nor the proof job has run (D-010). */
  label: PolicyLabelSchema.extract(['analysed', 'tested']),
  /** What the bounded ceiling check must report for the example. */
  expected: z.enum(['within_ceiling', 'exceeds_ceiling']),
});
export type CustomExample = z.infer<typeof CustomExampleSchema>;

export const CustomExamplesSchema = z.strictObject({
  pack: z.string().min(1),
  note: z.string().min(1),
  examples: z.array(CustomExampleSchema).min(1),
});
export type CustomExamples = z.infer<typeof CustomExamplesSchema>;

const InputValueSchema: z.ZodType<InputValue> = z.lazy(() =>
  z.union([
    z.string(),
    z.number().int(),
    z.boolean(),
    z.array(InputValueSchema),
    z.record(z.string(), InputValueSchema),
  ]),
);

/** One gateway call of a recorded session, as stored. Times are ISO 8601 in UTC. */
export const RecordedCallSchema = z.strictObject({
  at: z.iso.datetime(),
  /** The lane of the caller's token. */
  lane: z.string().min(1),
  /** `<target>___<tool>`. */
  tool: z.string().min(1),
  input: z.record(z.string(), InputValueSchema),
  /** When the tool answered successfully. Absent when the call was denied or failed. */
  respondedAt: z.iso.datetime().optional(),
});
export type RecordedCall = z.infer<typeof RecordedCallSchema>;

/** The gateway calls of one policy session (one run), in order. */
export const RecordedSessionSchema = z.strictObject({
  id: z.string().min(1),
  /** True for a hand-written stand-in. A real recording comes from the gateway's logs. */
  synthetic: z.boolean(),
  title: z.string().min(1),
  calls: z.array(RecordedCallSchema).min(1),
});
export type RecordedSession = z.infer<typeof RecordedSessionSchema>;
