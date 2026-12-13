import type { PolicyRecord, PolicyVariant } from '@bosun/contracts';

/**
 * A policy in one plain sentence. A pack variant has a written summary and a custom rule has the owner's own
 * sentence; a policy record itself carries only a title, so that is the fallback.
 */
export function plainRule(policy: PolicyRecord, variants: readonly PolicyVariant[]): string {
  const variant = variants.find((candidate) => candidate.variantId === policy.provenance.variantId);
  return variant?.summary ?? policy.provenance.sentence ?? policy.title;
}

/** Where a policy is in force, in words. `LOG_ONLY` is said plainly: it records and blocks nothing. */
export function enforcementWords(policy: PolicyRecord): string {
  if (policy.activations.length === 0) {
    return policy.status === 'active' ? 'Active' : `Not in force (${policy.status.replaceAll('_', ' ')})`;
  }
  return policy.activations
    .map((activation) =>
      activation.mode === 'ENFORCE'
        ? `Enforcing on ${activation.environment}`
        : `Logging only on ${activation.environment}: it blocks nothing yet`,
    )
    .join(' · ');
}

export const KIND_WORDS: Record<PolicyRecord['kind'], string> = {
  baseline: 'Platform baseline',
  variant: 'From your pack',
  custom: 'Your rule',
};
