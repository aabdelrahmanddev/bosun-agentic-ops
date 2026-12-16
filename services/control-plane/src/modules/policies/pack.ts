import { join } from 'node:path';
import {
  type JsonObject,
  type McpToolName,
  McpToolNameSchema,
  type PackRef,
  PlatformError,
  type PolicyVariant,
  PolicyVariantSchema,
  type ReleaseBundle,
} from '@bosun/contracts';
import type { PackPolicy } from '@bosun/core';
import { type LoadedPack, loadPack, type RenderedPack, renderPack } from '@bosun/policies';
import { buildSchema, type GatewaySchema, type PolicyDoc } from '@bosun/policy-kit';

/**
 * The tenant's vertical pack as the control plane uses it: the policy files of `policies/freight`, loaded once,
 * with what the registry and the compiler need derived from them. The pack is data; nothing here adds a rule.
 */

/** Pack releases are semantic versions; registry records count them as one integer that grows with the version. */
export function packVersionNumber(version: string): number {
  const [major = 0, minor = 0, patch = 0] = version.split('.').map(Number);
  return Math.max(1, major * 1_000_000 + minor * 1_000 + patch);
}

const ACTION = /AgentCore::Action::"([a-z][a-z0-9]{0,23}___[a-z][A-Za-z0-9]{0,47})"/g;

/** The tools a policy names in its action clause or temporal conditions. */
export function toolsOf(text: string): McpToolName[] {
  const names = new Set<string>();
  for (const match of text.matchAll(ACTION)) if (match[1] !== undefined) names.add(match[1]);
  return [...names].sort().map((name) => McpToolNameSchema.parse(name));
}

export interface PackPolicyInfo {
  readonly id: string;
  readonly title: string;
  readonly kind: 'baseline' | 'permit' | 'variant' | 'ceiling';
  readonly language: 'cedar' | 'dogwood';
  readonly label: 'verified' | 'proven_per_call' | 'analysed' | 'tested';
  /** The template, with `{{gatewayArn}}` unfilled. */
  readonly template: string;
  readonly tools: readonly McpToolName[];
}

/** A variant group whose tool a bundle binds, and the option the bundle was compiled under. */
export interface BoundVariantGroup {
  readonly groupId: string;
  readonly tool: string;
  readonly options: readonly string[];
  /** Undefined when the bundle carries none of the group's options (or, which the compiler never does, two). */
  readonly compiled: string | undefined;
}

export class Pack {
  readonly loaded: LoadedPack;
  readonly ref: PackRef;
  readonly schema: GatewaySchema;
  readonly policies: readonly PackPolicyInfo[];
  /** The pack's synthetic gateway sessions, replayed while a tenant has no recordings of its own. */
  readonly sessionsDir: string;

  constructor(dir: string) {
    this.loaded = loadPack(dir);
    this.sessionsDir = join(dir, 'fixtures', 'sessions');
    this.ref = { name: this.loaded.manifest.name, version: packVersionNumber(this.loaded.manifest.version) };
    this.schema = buildSchema(this.loaded.tools);
    this.policies = this.loaded.templates.map((policy) => ({
      id: policy.id,
      title: policy.title,
      kind: policy.kind,
      language: policy.language,
      label: policy.label,
      template: policy.template,
      tools: toolsOf(policy.template),
    }));
    for (const policy of this.policies) {
      if (policy.language === 'dogwood' && policy.kind !== 'ceiling') this.assertDurableTwin(policy.id);
    }
  }

  /**
   * Refuses a Dogwood (temporal) policy that has no durable limit twin: a variant option whose parameters fix
   * `perRunMinor` or `perRunCount` for the tool the policy names, which the compiler turns into the interceptor
   * ledger's limit (TD-07). Dogwood history lives in one policy session, and the executor renews the session
   * (a new generation) after a policy change answers 409; without the ledger twin, renewal would reset the limit
   * and a run could escape it. The ceiling set is exempt: it is checked against, never enforced.
   */
  assertDurableTwin(policyId: string): void {
    const policy = this.policy(policyId);
    if (policy === undefined || policy.language !== 'dogwood') return;
    const refuse: (why: string) => never = (why) => {
      throw new PlatformError(
        'validation',
        `Pack ${this.ref.name}: the temporal policy ${policyId} ${why}. A temporal limit needs a durable twin in ` +
          'the interceptor ledger, because renewing the policy session resets its history.',
        { details: { pack: this.ref.name, policyId } },
      );
    };
    const group = this.groupOf(policyId);
    if (group === undefined)
      refuse('is not an option of a variant group, so nothing fixes a durable limit for it');
    if (!policy.tools.some((tool) => tool === group.tool))
      refuse(`does not name ${group.tool}, the tool its variant group limits`);
    const parameters = variantParameters(group.id, policyId);
    const isLimit = (value: unknown) =>
      typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (!isLimit(parameters.perRunMinor) && !isLimit(parameters.perRunCount))
      refuse('has no perRunMinor or perRunCount in its variant parameters');
  }

  get verificationStatus(): 'not_run' | 'verified' | 'failed' {
    // The pack records `verified_with_assumptions` when Greenlight proved the variant under stated assumptions,
    // and `not_verified` when a run did not prove it.
    const status = this.loaded.manifest.verification.status;
    return status === 'verified_with_assumptions'
      ? 'verified'
      : status === 'not_verified'
        ? 'failed'
        : 'not_run';
  }

  render(gatewayArn: string): RenderedPack {
    return renderPack(this.loaded, { gatewayArn });
  }

  policy(id: string): PackPolicyInfo | undefined {
    return this.policies.find((policy) => policy.id === id);
  }

  /** The variant group a variant belongs to, and the group's default. */
  groupOf(variantId: string) {
    return this.loaded.manifest.variantGroups.find((group) => group.options.includes(variantId));
  }

  /**
   * The variant groups whose tool a bundle binds, each with the option it was compiled under (D-033). The compiler
   * puts the selected option of every group whose tool a step binds into the bundle's policy candidates, which the
   * signed manifest covers, so the bundle itself says which limit its durable twin (`toolBindings[].limits`) was
   * derived from.
   */
  boundGroups(bundle: Pick<ReleaseBundle, 'toolBindings' | 'policyCandidates'>): BoundVariantGroup[] {
    const bound = new Set<string>(bundle.toolBindings.flatMap((binding) => binding.tools));
    const candidates = bundle.policyCandidates.map((candidate) => candidate.name);
    return this.loaded.manifest.variantGroups
      .filter((group) => bound.has(group.tool))
      .map((group) => {
        const compiled = candidates.filter((name) => group.options.includes(name));
        return {
          groupId: group.id,
          tool: group.tool,
          options: [...group.options],
          compiled: compiled.length === 1 ? compiled[0] : undefined,
        };
      });
  }

  /** Every option of every variant group, in the contract's shape. */
  variants(): PolicyVariant[] {
    const { manifest } = this.loaded;
    return manifest.variantGroups.flatMap((group) =>
      group.options.flatMap((id) => {
        const policy = this.policy(id);
        if (policy === undefined) return [];
        return [
          PolicyVariantSchema.parse({
            variantId: id,
            pack: this.ref,
            tool: group.tool,
            title: policy.title,
            summary: `${group.title}: ${policy.title}.${id === group.default ? ' The pack default.' : ''}`,
            proofStatement:
              policy.label === 'verified'
                ? `Verified with ${manifest.verification.tool}; see the verification report.`
                : `Not verified. ${manifest.verification.note}`,
            language: policy.language,
            text: policy.template,
            assurance: policy.label,
            parameters: variantParameters(group.id, id),
            verificationReportRef: `${manifest.name}@${manifest.version}/${manifest.verification.reportPath}`,
            replayReportRef: `/api/policies/variants/${id}/report`,
          }),
        ];
      }),
    );
  }

  /** The pack policies a workflow may need, offered to the compiler: the permits and the chosen variants. */
  compilerPolicies(selectedVariantIds: readonly string[]): PackPolicy[] {
    return this.policies
      .filter(
        (policy) =>
          (policy.kind === 'permit' ||
            (policy.kind === 'variant' && selectedVariantIds.includes(policy.id))) &&
          policy.tools.length > 0,
      )
      .map((policy) => ({
        name: policy.id,
        language: policy.language,
        text: policy.template,
        tools: [...policy.tools],
      }));
  }

  /** The chosen option of each variant group: the tenant's selection or the group default. */
  effectiveVariants(selections: Readonly<Record<string, string>>): string[] {
    return this.loaded.manifest.variantGroups.map((group) => {
      const chosen = selections[group.tool];
      return chosen !== undefined && group.options.includes(chosen) ? chosen : group.default;
    });
  }

  /** Policy documents for the evaluators, rendered for one gateway. */
  documents(rendered: RenderedPack, kinds: readonly ('baseline' | 'permits' | 'ceiling')[]): PolicyDoc[] {
    return kinds.flatMap((kind) => [...rendered[kind]]);
  }
}

/**
 * The values a variant fixes, which the compiler turns into durable limits. The pack's run-fee group encodes its
 * limit in minor units in the option id (`variant_run_fee_limit_50000`); the pack manifest has no field for it.
 */
function variantParameters(groupId: string, variantId: string): JsonObject {
  const limit = /_(\d+)$/.exec(variantId)?.[1];
  if (groupId === 'run_fee_limit' && limit !== undefined)
    return { perRunMinor: Number(limit), currency: 'EUR' };
  return {};
}
