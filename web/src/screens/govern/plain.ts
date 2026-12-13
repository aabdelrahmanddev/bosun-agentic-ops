import type {
  EnforcementMode,
  Environment,
  PolicyRecord,
  PolicyVariant,
  ReplaySource,
} from '@bosun/contracts';

/**
 * A policy in one plain sentence. A pack variant has a written summary; any other policy carries its plain
 * `reading` (for a custom rule, the reading its owner confirmed); the owner's sentence and the title are the
 * fallbacks.
 */
export function plainRule(policy: PolicyRecord, variants: readonly PolicyVariant[]): string {
  const variant = variants.find((candidate) => candidate.variantId === policy.provenance.variantId);
  return variant?.summary ?? policy.reading ?? policy.provenance.sentence ?? policy.title;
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

/** Which sessions a replay used, said plainly. */
export const REPLAY_SOURCE_WORDS: Record<ReplaySource, string> = {
  tenant_recordings: 'Replayed against your recorded runs',
  pack_fixtures: "Replayed against the pack's sample sessions",
};

/** The source a replay names, or, from a server that does not name it yet, the one its `synthetic` flag means. */
export function replaySource(replay: {
  synthetic: boolean;
  source?: ReplaySource | undefined;
}): ReplaySource {
  return replay.source ?? (replay.synthetic ? 'pack_fixtures' : 'tenant_recordings');
}

export const KIND_WORDS: Record<PolicyRecord['kind'], string> = {
  baseline: 'Platform baseline',
  variant: 'From your pack',
  custom: 'Your rule',
};

/** The next step of a custom policy's soak: log-only, then enforce, on test before prod. */
export interface ActivationStep {
  environment: Environment;
  mode: EnforcementMode;
  /** The button. */
  action: string;
  /** What the step does, in a sentence. */
  effect: string;
}

/**
 * What a confirmed custom policy can do next, in the order the control plane accepts: it enforces only after a
 * log-only soak in the same environment, and reaches prod only after it enforces on test. `undefined` when it
 * enforces everywhere, or when it is not a custom policy (pack and baseline policies are not activated one by
 * one).
 */
export function nextActivation(policy: PolicyRecord): ActivationStep | undefined {
  if (policy.kind !== 'custom' || policy.status !== 'active') {
    return undefined;
  }
  const on = (environment: Environment) =>
    policy.activations.find((activation) => activation.environment === environment)?.mode;
  const test = on('test');
  const prod = on('prod');
  if (test === undefined) {
    return {
      environment: 'test',
      mode: 'LOG_ONLY',
      action: 'Start logging on test',
      effect: 'It records what it would block on test, and blocks nothing.',
    };
  }
  if (test === 'LOG_ONLY') {
    return {
      environment: 'test',
      mode: 'ENFORCE',
      action: 'Enforce on test',
      effect: 'It starts blocking on test. Check what it logged first.',
    };
  }
  if (prod === undefined) {
    return {
      environment: 'prod',
      mode: 'LOG_ONLY',
      action: 'Start logging on prod',
      effect: 'It records what it would block on prod, and blocks nothing.',
    };
  }
  if (prod === 'LOG_ONLY') {
    return {
      environment: 'prod',
      mode: 'ENFORCE',
      action: 'Enforce on prod',
      effect: 'It starts blocking on prod.',
    };
  }
  return undefined;
}
