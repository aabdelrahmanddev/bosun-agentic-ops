import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MCP_NAME_SEPARATOR } from '@bosun/contracts';
import { z } from 'zod';
import { repoPath } from './shared.ts';

/**
 * Reads the policies of a pack that the tenant stacks create in each policy engine: the platform baseline
 * (forbids that cap every tool) and the permits. Variants are selected by a tenant and applied at run time
 * by the control plane; the ceiling set is used by the proof job and is never deployed.
 *
 * Only the fields this loader needs are parsed here. The full manifest format and its consistency rules
 * belong to `@bosun/policy-kit` and are tested in `policies/`.
 */

const ManifestSchema = z.object({
  name: z.string().min(1),
  version: z.string().min(1),
  placeholders: z.array(z.string()).default([]),
  policies: z.array(
    z.object({
      id: z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,47}$/),
      file: z.string().min(1),
      kind: z.string().min(1),
      language: z.enum(['cedar', 'dogwood']),
      title: z.string().min(1).optional(),
    }),
  ),
});

export const DEPLOYED_POLICY_KINDS = ['baseline', 'permit'] as const;
export const GATEWAY_ARN_PLACEHOLDER = '{{gatewayArn}}';

export interface PackPolicy {
  readonly id: string;
  readonly kind: (typeof DEPLOYED_POLICY_KINDS)[number];
  readonly language: 'cedar' | 'dogwood';
  readonly title: string;
  /** The policy text without its comment lines, still holding the `{{gatewayArn}}` placeholder. */
  readonly statement: string;
  /** The gateway targets whose tools the policy names (`tms`, `slack`, `mail`). Empty for a policy about every tool. */
  readonly targets: readonly string[];
}

export interface PolicyPack {
  readonly name: string;
  readonly version: string;
  readonly policies: readonly PackPolicy[];
}

export const FREIGHT_PACK_DIR = repoPath('policies/freight');

const ACTION_NAME = /AgentCore::Action::"([a-z][a-z0-9]{0,23})___[A-Za-z0-9]+"/g;

/** Comment lines hold the id, the rule in words and its provenance. They are for readers of the repository. */
function withoutCommentLines(text: string): string {
  return text
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('//'))
    .join('\n')
    .trim();
}

function isDeployedKind(kind: string): kind is PackPolicy['kind'] {
  return DEPLOYED_POLICY_KINDS.some((deployed) => deployed === kind);
}

/**
 * Loads a pack folder. A folder without `pack.json` yields an empty pack, so that the stacks synthesise
 * before the pack exists; a manifest that is present and wrong is an error.
 */
export function loadPolicyPack(dir: string = FREIGHT_PACK_DIR): PolicyPack {
  const manifestPath = join(dir, 'pack.json');
  if (!existsSync(manifestPath)) return { name: 'none', version: '0.0.0', policies: [] };

  const raw: unknown = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const manifest = ManifestSchema.parse(raw);

  const policies = manifest.policies.flatMap((entry): PackPolicy[] => {
    if (!isDeployedKind(entry.kind)) return [];
    const statement = withoutCommentLines(readFileSync(join(dir, entry.file), 'utf8'));
    if (statement === '') throw new Error(`${entry.file}: the policy file holds no statement`);

    const unknownPlaceholder = /\{\{([A-Za-z0-9_]+)\}\}/g
      .exec(statement.replaceAll(GATEWAY_ARN_PLACEHOLDER, ''))
      ?.at(1);
    if (unknownPlaceholder !== undefined) {
      throw new Error(`${entry.file}: placeholder {{${unknownPlaceholder}}} has no value at deployment`);
    }
    const targets = [...new Set([...statement.matchAll(ACTION_NAME)].flatMap((match) => match[1] ?? []))];
    return [
      {
        id: entry.id,
        kind: entry.kind,
        language: entry.language,
        title: entry.title ?? entry.id,
        statement,
        targets,
      },
    ];
  });

  return { name: manifest.name, version: manifest.version, policies };
}

/** True if every tool the policy names belongs to a target the gateway has. */
export function policyApplies(policy: PackPolicy, deployedTargets: ReadonlySet<string>): boolean {
  return policy.targets.every((target) => deployedTargets.has(target));
}

/** `tms___postCharge` for target `tms` and tool `postCharge`. Kept here so tests can build names the same way. */
export function actionName(target: string, tool: string): string {
  return `${target}${MCP_NAME_SEPARATOR}${tool}`;
}
