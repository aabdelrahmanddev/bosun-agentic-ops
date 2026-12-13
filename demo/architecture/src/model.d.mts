// Types of model.mjs, for TypeScript importers (infra/test/architecture.test.ts). The page itself is plain
// JavaScript; build.test.mjs checks the same shapes at run time.

/** A construct path relative to its stack; `<env>` stands for every environment, a final `*` for a prefix. */
export type ConstructPath = string;

/** A Tenant-stack construct that exists only under a deploy-time condition (CONDITIONS). */
export interface ConditionalConstruct {
  readonly path: ConstructPath;
  readonly when: ConditionName;
}

export type ConstructEntry = ConstructPath | ConditionalConstruct;

export type StackKey = 'Guardrails' | 'Build' | 'Cell' | 'Web' | 'Pool' | 'Tenant' | 'Sandbox';

export type ConditionName = 'tms' | 'slack' | 'mail';

/** Deployed by a stack of the CDK app. */
export interface DeployedResource {
  readonly stack: StackKey;
  readonly constructs: readonly ConstructEntry[];
}

/** Created at run time by the control plane's deployer in the pool account; `name` is its contracts name. */
export interface RuntimeResource {
  readonly stack: null;
  readonly createdBy: 'control plane deployer';
  readonly account: 'pool';
  readonly name: string;
}

/** Not deployed by this repository. */
export interface ExternalResource {
  readonly stack: null;
  readonly external: string;
}

export type Resource = DeployedResource | RuntimeResource | ExternalResource;

export interface ModelNode {
  readonly id: string;
  readonly icon: string;
  readonly title: string;
  readonly sub?: string;
  readonly x: number;
  readonly y: number;
  readonly optional?: boolean;
  readonly runtime?: boolean;
  readonly resource: Resource;
}

export interface ModelGroup {
  readonly id: string;
  readonly kind: string;
  readonly label: string;
  readonly sub?: string;
  readonly x: number;
  readonly y: number;
  readonly w: number;
  readonly h: number;
  readonly subBelow?: boolean;
  readonly align?: 'right';
}

export interface ModelEdge {
  readonly from: string;
  readonly to: string;
  readonly step?: number;
  readonly steps?: readonly number[];
  readonly [option: string]: unknown;
}

export interface View {
  readonly id: string;
  readonly title: string;
  readonly subtitle: string;
  readonly desc: string;
  readonly size: readonly [number, number];
  readonly key?: { readonly x: number; readonly y: number };
  readonly groups: readonly ModelGroup[];
  readonly nodes: readonly ModelNode[];
  readonly edges: readonly ModelEdge[];
  readonly steps: readonly { readonly n: number; readonly text: string }[];
}

export declare const STACKS: Readonly<Record<StackKey, string>>;
export declare const CONDITIONS: Readonly<
  Record<ConditionName, { readonly optional: boolean; readonly text: string }>
>;
export declare const views: readonly View[];
export declare const BUILT: { readonly stages: string; readonly region: string; readonly accounts: string };
