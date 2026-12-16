import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  type CustomExample,
  CustomExamplesSchema,
  type PackManifest,
  PackManifestSchema,
  type PackPolicyEntry,
  type PolicyDoc,
  PolicyKitError,
  type Principal,
  type RecordedSession,
  RecordedSessionSchema,
  renderTemplate,
  type SessionCall,
} from '@bosun/policy-kit';

/**
 * `@bosun/policies`: the policy packs as files, and the loader that turns a pack folder into policy
 * documents. A pack is data; this package adds no rule of its own to it.
 */

export const FREIGHT_PACK_DIR = fileURLToPath(new URL('../freight', import.meta.url));
export const FREIGHT_SESSIONS_DIR = join(FREIGHT_PACK_DIR, 'fixtures', 'sessions');
export const CUSTOM_EXAMPLES_DIR = fileURLToPath(new URL('../custom-examples', import.meta.url));

/** The three caller lanes of a gateway (§6.5). The lane arrives in the token's `scope` claim. */
export const LANES = ['agent', 'step', 'approved'] as const;
export type Lane = (typeof LANES)[number];

/**
 * A caller on one lane, as tests and replays present it. Each lane is its own OAuth client, so each has its
 * own principal id; the ids here are stand-ins for the client ids a deployment creates.
 */
export function lanePrincipal(lane: Lane): Principal {
  return { id: `bosun-${lane}-client`, tags: { scope: `lane.${lane}` } };
}

/**
 * The callers a bounded check probes as: the three lanes, a token with a scope that names no lane, and a
 * token with no scope at all.
 */
export function probePrincipals(): Principal[] {
  return [
    ...LANES.map(lanePrincipal),
    { id: 'client-without-lane', tags: { scope: 'openid profile' } },
    { id: 'client-without-scope', tags: {} },
  ];
}

/** A policy as stored: text with `{{placeholders}}` that the deployer fills per tenant and environment. */
export interface PolicyTemplate extends PackPolicyEntry {
  readonly template: string;
}

export interface LoadedPack {
  readonly dir: string;
  readonly manifest: PackManifest;
  readonly templates: readonly PolicyTemplate[];
  /** The gateway's tool list in `tools/list` shape, for `buildSchema`. */
  readonly tools: readonly unknown[];
  /** True once a verification report exists at the manifest's `verification.reportPath`. */
  readonly verificationReportExists: boolean;
}

function fail(message: string): never {
  throw new PolicyKitError('pack', message);
}

/** Typed as `unknown` so that every file read here is parsed against its schema before use. */
function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, 'utf8'));
}

function policyFilesUnder(dir: string): string[] {
  return readdirSync(dir, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('.cedar'))
    .map((path) => path.split(sep).join('/'))
    .sort();
}

/** The id a policy file states in its header comment. The file and the manifest must agree on it. */
function headerId(text: string): string | undefined {
  return /^\/\/ id: (\S+)$/m.exec(text)?.[1];
}

/**
 * Reads a pack folder: the manifest, every policy file it lists and the tool list. Refuses a folder whose
 * files and manifest disagree, because a policy file nobody listed is a policy nobody tests or deploys, and
 * refuses any claim of verification for which no report is stored.
 */
export function loadPack(dir: string = FREIGHT_PACK_DIR): LoadedPack {
  const parsed = PackManifestSchema.safeParse(readJson(join(dir, 'pack.json')));
  if (!parsed.success) {
    fail(
      `pack.json: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  const manifest = parsed.data;

  const listed = manifest.policies.map((policy) => policy.file).sort();
  const onDisk = policyFilesUnder(dir);
  const unlisted = onDisk.filter((file) => !listed.includes(file));
  const missing = listed.filter((file) => !onDisk.includes(file));
  if (unlisted.length > 0) fail(`policy files not in pack.json: ${unlisted.join(', ')}`);
  if (missing.length > 0) fail(`pack.json lists files that do not exist: ${missing.join(', ')}`);

  const templates = manifest.policies.map((policy) => {
    const template = readFileSync(join(dir, policy.file), 'utf8');
    if (headerId(template) !== policy.id) {
      fail(`${policy.file}: the header must state "// id: ${policy.id}"`);
    }
    return { ...policy, template };
  });

  const verificationReportExists = existsSync(join(dir, manifest.verification.reportPath));
  const claimsVerification =
    manifest.verification.status !== 'not_run' ||
    manifest.policies.some(
      (policy) => policy.label === 'verified' || policy.verification.status !== 'not_run',
    );
  if (claimsVerification && !verificationReportExists) {
    fail(`pack.json claims a verification, and no report exists at ${manifest.verification.reportPath}`);
  }

  const toolList = readJson(join(dir, manifest.toolSchema));
  const tools =
    typeof toolList === 'object' && toolList !== null && 'tools' in toolList && Array.isArray(toolList.tools)
      ? toolList.tools
      : fail(`${manifest.toolSchema}: expected { "tools": [...] }`);

  return { dir, manifest, templates, tools, verificationReportExists };
}

/** The pack's policies by role, rendered for one gateway. */
export interface RenderedPack {
  /** Platform `forbid` policies. Always enforced; no tenant choice changes them. */
  readonly baseline: readonly PolicyDoc[];
  readonly permits: readonly PolicyDoc[];
  /** Every option of every variant group. `selectPolicies` picks one per group. */
  readonly variants: readonly PolicyDoc[];
  /** The most a tenant may permit. Checked against; never deployed. */
  readonly ceiling: readonly PolicyDoc[];
}

/** Fills the placeholders of every policy of the pack. */
export function renderPack(pack: LoadedPack, vars: Readonly<Record<string, string>>): RenderedPack {
  const render = (kind: PackPolicyEntry['kind']): PolicyDoc[] =>
    pack.templates
      .filter((policy) => policy.kind === kind)
      .map((policy) => ({
        id: policy.id,
        language: policy.language,
        kind: policy.kind,
        label: policy.label,
        text: renderTemplate(policy.template, vars),
      }));
  return {
    baseline: render('baseline'),
    permits: render('permit'),
    variants: render('variant'),
    ceiling: render('ceiling'),
  };
}

export interface PolicySelection {
  /** What the tenant chose or was given: the permits and one variant per group. */
  readonly tenant: readonly PolicyDoc[];
  /** What the gateway's engine holds: the baseline and the tenant's set. */
  readonly enforced: readonly PolicyDoc[];
  /** The variant in force per group id. */
  readonly variants: Readonly<Record<string, string>>;
}

/**
 * Builds a tenant's policy set from the pack: the permits and, for each variant group, the chosen option or
 * the group's default. `choices` maps a group id to a policy id of that group.
 */
export function selectPolicies(
  pack: LoadedPack,
  rendered: RenderedPack,
  choices: Readonly<Record<string, string>> = {},
): PolicySelection {
  const groups = pack.manifest.variantGroups;
  for (const groupId of Object.keys(choices)) {
    if (!groups.some((group) => group.id === groupId)) fail(`unknown variant group "${groupId}"`);
  }
  const variants: Record<string, string> = {};
  const chosen: PolicyDoc[] = [];
  for (const group of groups) {
    const choice = choices[group.id] ?? group.default;
    if (!group.options.includes(choice)) fail(`"${choice}" is not an option of variant group "${group.id}"`);
    const policy = rendered.variants.find((variant) => variant.id === choice);
    if (policy === undefined) fail(`variant "${choice}" has no policy file`);
    variants[group.id] = choice;
    chosen.push(policy);
  }
  const tenant = [...rendered.permits, ...chosen];
  return { tenant, enforced: [...rendered.baseline, ...tenant], variants };
}

/** Reads the recorded sessions of a folder, ordered by file name. */
export function loadSessions(dir: string = FREIGHT_SESSIONS_DIR): RecordedSession[] {
  return readdirSync(dir, { encoding: 'utf8' })
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const parsed = RecordedSessionSchema.safeParse(readJson(join(dir, name)));
      if (!parsed.success) {
        fail(
          `${name}: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
        );
      }
      return parsed.data;
    });
}

function epochSeconds(iso: string): number {
  return Math.floor(Date.parse(iso) / 1000);
}

/** Turns a recorded session into the calls the replay evaluates, for the gateway the policies are rendered for. */
export function toSessionCalls(session: RecordedSession, gatewayArn: string): SessionCall[] {
  return session.calls.map((call, index) => {
    const lane = LANES.find((candidate) => candidate === call.lane);
    if (lane === undefined) fail(`${session.id}: call ${index} has unknown lane "${call.lane}"`);
    const request = {
      principal: lanePrincipal(lane),
      action: call.tool,
      resource: gatewayArn,
      input: call.input,
      at: epochSeconds(call.at),
    };
    return call.respondedAt === undefined
      ? request
      : { ...request, respondedAt: epochSeconds(call.respondedAt) };
  });
}

export interface LoadedCustomExample extends CustomExample {
  readonly template: string;
  readonly propertyTemplate?: string;
}

/** Reads the custom-policy examples: tenant-written rules that are not part of any pack. */
export function loadCustomExamples(dir: string = CUSTOM_EXAMPLES_DIR): LoadedCustomExample[] {
  const parsed = CustomExamplesSchema.safeParse(readJson(join(dir, 'examples.json')));
  if (!parsed.success) {
    fail(
      `examples.json: ${parsed.error.issues.map((issue) => `${issue.path.join('.')}: ${issue.message}`).join('; ')}`,
    );
  }
  const referenced = parsed.data.examples.flatMap((example) =>
    example.property === undefined ? [example.policy] : [example.policy, example.property.file],
  );
  const unlisted = policyFilesUnder(dir).filter((file) => !referenced.includes(file));
  if (unlisted.length > 0) fail(`policy files not in examples.json: ${unlisted.join(', ')}`);

  return parsed.data.examples.map((example) => {
    const template = readFileSync(join(dir, example.policy), 'utf8');
    if (headerId(template) !== example.id)
      fail(`${example.policy}: the header must state "// id: ${example.id}"`);
    if (example.property === undefined) return { ...example, template };
    const propertyTemplate = readFileSync(join(dir, example.property.file), 'utf8');
    if (headerId(propertyTemplate) !== example.property.id) {
      fail(`${example.property.file}: the header must state "// id: ${example.property.id}"`);
    }
    return { ...example, template, propertyTemplate };
  });
}

/** Renders one custom example into the documents the checks take. */
export function renderCustomExample(
  example: LoadedCustomExample,
  vars: Readonly<Record<string, string>>,
): { readonly policy: PolicyDoc; readonly property?: PolicyDoc } {
  const policy: PolicyDoc = {
    id: example.id,
    language: example.language,
    kind: 'custom',
    label: example.label,
    text: renderTemplate(example.template, vars),
  };
  if (example.property === undefined || example.propertyTemplate === undefined) return { policy };
  return {
    policy,
    property: {
      id: example.property.id,
      language: 'cedar',
      kind: 'property',
      label: example.label,
      text: renderTemplate(example.propertyTemplate, vars),
    },
  };
}
