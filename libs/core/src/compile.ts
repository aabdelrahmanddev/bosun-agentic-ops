import {
  type AgentConfig,
  AgentConfigSchema,
  BUNDLE_SCHEMA_VERSION,
  type BundleManifest,
  type CompiledStep,
  type CompileIssue,
  type ContextPack,
  DEFAULT_EVALUATION_THRESHOLDS,
  type DurableLimit,
  DurableLimitSchema,
  type EvaluationGate,
  type ExecutionPlan,
  ExecutionPlanSchema,
  findTool,
  type JsonValue,
  JsonValueSchema,
  type McpToolName,
  type ModelBinding,
  type ModelRole,
  type OntologyRule,
  type PolicyCandidate,
  type PolicyVariant,
  type ReleaseBundle,
  ReleaseBundleSchema,
  type RetryPlan,
  type Sha256Hex,
  type Step,
  type ToolBinding,
  type ToolDescriptor,
  versionedRef,
  type WorkflowSpec,
  WorkflowSpecSchema,
} from '@bosun/contracts';
import { isSideEffecting } from './action.ts';
import { buildStateMachine } from './asl.ts';
import type { PriceTable } from './cost.ts';
import { DEFAULT_RETRY, DEFAULT_TIMEOUT_SECONDS } from './defaults.ts';
import { parseIsoDurationSeconds } from './duration.ts';
import { hashJson } from './hashing.ts';
import type { RuleRegistry } from './rules.ts';
import { hasErrors, validateWorkflow } from './validate.ts';

/**
 * The compiler (§6.2): a Workflow Spec and everything it refers to go in, a release bundle comes out.
 *
 * Compilation is a pure function. It reads no clock and nothing outside its input, so the same input gives
 * the same bundle and the same hashes on any machine, and a bundle can be checked by compiling it again.
 * Model ids enter only through `models`, which the caller takes from the stage config.
 */

/** A policy of the tenant's pack, offered to the compiler so that it can say which ones this workflow needs. */
export type PackPolicy = Pick<PolicyCandidate, 'name' | 'language' | 'text' | 'tools'>;

export interface CompileInput {
  /** The spec document as written. It is parsed here, so schema faults come back as issues. */
  readonly spec: unknown;
  /** The tools on the tenant's gateway. */
  readonly tools: readonly ToolDescriptor[];
  /** SOP path, as written in an agent definition, to the SOP text. */
  readonly sops: Readonly<Record<string, string>>;
  /** The model behind each role in this stage. */
  readonly models: Readonly<Record<ModelRole, ModelBinding>>;
  /** Roles whose fallback model also passed this workflow's evaluation suite. Others get no fallback. */
  readonly fallbackEvaluatedRoles?: readonly ModelRole[];
  /** The approved part of the ontology version the spec pins. */
  readonly contextPack: ContextPack;
  /** The pack's permits and the tenant's selected variants. */
  readonly packPolicies?: readonly PackPolicy[];
  /** Durable limits per tool, from the tenant's selected variants (see `durableLimitsFromVariants`). */
  readonly durableLimits?: Readonly<Record<string, DurableLimit>>;
  /** The rule implementations. Defaults to the freight pack's. */
  readonly rules?: RuleRegistry;
  /** With prices, the budget is compared with the dearest agent step. */
  readonly prices?: PriceTable;
}

export type CompileResult =
  /** `issues` holds warnings only. */
  | { readonly ok: true; readonly bundle: ReleaseBundle; readonly issues: readonly CompileIssue[] }
  | { readonly ok: false; readonly issues: readonly CompileIssue[] };

/**
 * The durable limits a set of selected variants fixes: `perRunMinor` becomes the most a tool's monetary
 * field may add up to in one run, `perRunCount` the most calls. When two variants limit the same tool, the
 * stricter value holds.
 */
export function durableLimitsFromVariants(variants: readonly PolicyVariant[]): Record<string, DurableLimit> {
  const limits: Record<string, DurableLimit> = {};
  const stricter = (held: number | undefined, value: JsonValue | undefined): number | undefined => {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return held;
    return held === undefined ? value : Math.min(held, value);
  };
  for (const variant of [...variants].sort((left, right) => (left.variantId < right.variantId ? -1 : 1))) {
    const held = Object.hasOwn(limits, variant.tool) ? limits[variant.tool] : undefined;
    const sumMinor = stricter(held?.sumMinor, variant.parameters.perRunMinor);
    const count = stricter(held?.count, variant.parameters.perRunCount);
    if (sumMinor === undefined && count === undefined) continue;
    limits[variant.tool] = DurableLimitSchema.parse({
      ...(sumMinor === undefined ? {} : { sumMinor }),
      ...(count === undefined ? {} : { count }),
    });
  }
  return limits;
}

/**
 * The limit every write that an agent step holds gets, whatever the variants say: one call per run. The SOP's
 * "exactly once" is then enforced at the interceptor, outside the model, so an instruction planted in a tool
 * result can make the agent write at most once. There is no spec field to raise it.
 */
const AGENT_WRITE_LIMIT: DurableLimit = { count: 1 };

/** The stricter of two limits, field by field. A field that is absent sets no bound. */
function stricterLimit(
  left: DurableLimit | undefined,
  right: DurableLimit | undefined,
): DurableLimit | undefined {
  if (left === undefined || right === undefined) return left ?? right;
  const lower = (a: number | undefined, b: number | undefined) =>
    a === undefined ? b : b === undefined ? a : Math.min(a, b);
  const sumMinor = lower(left.sumMinor, right.sumMinor);
  const count = lower(left.count, right.count);
  return {
    ...(sumMinor === undefined ? {} : { sumMinor }),
    ...(count === undefined ? {} : { count }),
  };
}

function retryPlan(step: Step): RetryPlan {
  if (step.retry === undefined) return DEFAULT_RETRY;
  const backoff = step.retry.backoff ?? DEFAULT_RETRY;
  return {
    maxAttempts: step.retry.maxAttempts,
    intervalSeconds: backoff.intervalSeconds,
    rate: backoff.rate,
    maxDelaySeconds: backoff.maxDelaySeconds,
  };
}

/** Thrown inside the compiler when validation let something through that it should have refused. */
class CompilerFault extends Error {}

function compileStep(spec: WorkflowSpec, step: Step, input: CompileInput): CompiledStep {
  const base = {
    id: step.id,
    ...(step.when === undefined ? {} : { when: step.when }),
    ...(step.foreach === undefined ? {} : { foreach: step.foreach }),
    input: step.input ?? {},
    retry: retryPlan(step),
  };
  const timeout = step.timeout === undefined ? undefined : parseIsoDurationSeconds(step.timeout);

  switch (step.kind) {
    case 'agent': {
      const agent = spec.agents.find(
        (candidate) => versionedRef(candidate.name, candidate.version) === step.agent,
      );
      if (agent === undefined) throw new CompilerFault(`agent ${step.agent}`);
      const mode = agent.tools.length === 0 ? 'model_call' : 'session';
      return {
        ...base,
        kind: 'agent',
        agent: step.agent,
        mode,
        timeoutSeconds:
          timeout ??
          (mode === 'session' ? DEFAULT_TIMEOUT_SECONDS.agentSession : DEFAULT_TIMEOUT_SECONDS.modelCall),
      };
    }
    case 'rule': {
      const rules = step.rules.map((iri): OntologyRule => {
        const element = input.contextPack.elements.find((candidate) => candidate.iri === iri);
        if (element === undefined || element.kind !== 'rule') throw new CompilerFault(`rule ${iri}`);
        return element;
      });
      return {
        ...base,
        kind: 'rule',
        rules,
        ports: step.ports,
        timeoutSeconds: timeout ?? DEFAULT_TIMEOUT_SECONDS.rule,
      };
    }
    case 'approval':
      // An approval waits for as long as its routing says; a step time-out has no meaning for it.
      return {
        ...base,
        kind: 'approval',
        approval: step.approval,
        timeoutSeconds: parseIsoDurationSeconds(step.approval.expires),
      };
    case 'tool': {
      const tool = findTool(input.tools, step.tool);
      if (tool === undefined) throw new CompilerFault(`tool ${step.tool}`);
      const { keyArgument } = tool.idempotency;
      let compensate: Extract<CompiledStep, { kind: 'tool' }>['compensate'];
      if (isSideEffecting(tool) && step.compensate !== undefined && step.compensate !== 'none') {
        const undo = findTool(input.tools, step.compensate.tool);
        const undoKey = undo?.idempotency.keyArgument;
        if (undo === undefined || undoKey === undefined)
          throw new CompilerFault(`compensation of ${step.id}`);
        compensate = { tool: undo.mcpName, input: step.compensate.input, keyArgument: undoKey };
      }
      return {
        ...base,
        kind: 'tool',
        tool: tool.mcpName,
        // The catalogue's risk and mode, not the spec's: the spec only repeats them for the reviewer.
        risk: tool.risk,
        idempotency: {
          mode: tool.idempotency.mode,
          ...(keyArgument === undefined ? {} : { keyArgument }),
          ...(step.idempotency?.key === undefined ? {} : { keyFields: step.idempotency.key }),
        },
        ...(tool.reconcile === undefined ? {} : { reconcile: tool.reconcile }),
        ...(tool.monetary === undefined ? {} : { monetary: tool.monetary }),
        ...(compensate === undefined ? {} : { compensate }),
        // Without a statement in the spec, a denial fails the step.
        onDeny: step.onDeny ?? { action: 'fail' },
        timeoutSeconds: timeout ?? DEFAULT_TIMEOUT_SECONDS.tool,
      };
    }
  }
}

function sortedUnique<Value extends string>(values: readonly Value[]): Value[] {
  return [...new Set(values)].sort();
}

/** The tools a step's run context must allow: what it calls, what reconciles it, what undoes it. */
function toolsOfStep(step: CompiledStep, agents: readonly AgentConfig[]): McpToolName[] {
  if (step.kind === 'agent')
    return sortedUnique(agents.find((agent) => agent.ref === step.agent)?.tools ?? []);
  if (step.kind !== 'tool') return [];
  return sortedUnique([
    step.tool,
    ...(step.reconcile === undefined ? [] : [step.reconcile.tool]),
    ...(step.compensate === undefined ? [] : [step.compensate.tool]),
  ]);
}

function asJson(value: unknown): JsonValue {
  return JsonValueSchema.parse(value);
}

/** The manifest of a bundle's parts. The same function checks a bundle that was read back from storage. */
function manifestOf(
  spec: WorkflowSpec,
  parts: Pick<
    ReleaseBundle,
    'stateMachine' | 'agents' | 'toolBindings' | 'policyCandidates' | 'evaluation'
  > & {
    plan: ExecutionPlan;
  },
): BundleManifest {
  const agentHashes: Record<string, Sha256Hex> = {};
  for (const agent of parts.agents) agentHashes[agent.ref] = hashJson(asJson(agent));
  return {
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    workflow: versionedRef(spec.metadata.name, spec.metadata.version),
    specHash: hashJson(asJson(spec)),
    ontologyVersion: spec.ontology,
    modelIds: sortedUnique(
      parts.agents.flatMap((agent) => [
        agent.modelId,
        ...(agent.fallbackModelId === undefined ? [] : [agent.fallbackModelId]),
      ]),
    ),
    parts: {
      stateMachine: hashJson(parts.stateMachine),
      agents: agentHashes,
      toolBindings: hashJson(asJson(parts.toolBindings)),
      policyCandidates: hashJson(asJson(parts.policyCandidates)),
      evaluation: hashJson(asJson(parts.evaluation)),
      plan: hashJson(asJson(parts.plan)),
    },
  };
}

export function compileWorkflow(input: CompileInput): CompileResult {
  const parsed = WorkflowSpecSchema.safeParse(input.spec);
  if (!parsed.success) {
    return {
      ok: false,
      issues: parsed.error.issues.map((issue) => ({
        severity: 'error',
        code: 'schema',
        message: issue.message,
        path: issue.path.map((segment) => (typeof segment === 'number' ? segment : String(segment))),
      })),
    };
  }
  const spec = parsed.data;
  const issues = validateWorkflow(spec, {
    tools: input.tools,
    sops: input.sops,
    contextPack: input.contextPack,
    models: input.models,
    ...(input.rules === undefined ? {} : { rules: input.rules }),
    ...(input.prices === undefined ? {} : { prices: input.prices }),
  });
  if (hasErrors(issues) || spec.evaluation === undefined) return { ok: false, issues };

  let plan: ExecutionPlan;
  try {
    plan = ExecutionPlanSchema.parse({
      persona: spec.persona,
      maxCostUsdCents: spec.budget.maxCostUsdCents,
      deadlineSeconds: parseIsoDurationSeconds(spec.budget.deadline),
      trigger: spec.trigger,
      steps: spec.steps.map((step) => compileStep(spec, step, input)),
    });
  } catch (thrown) {
    if (!(thrown instanceof CompilerFault)) throw thrown;
    // Validation reports everything a compiled step looks up; reaching this is a fault of the validator.
    const fault: CompileIssue = {
      severity: 'error',
      code: 'compiler_fault',
      message: `The compiler could not resolve ${thrown.message} after validation passed.`,
      path: ['steps'],
    };
    return { ok: false, issues: [...issues, fault] };
  }

  const fallbackRoles = new Set(input.fallbackEvaluatedRoles ?? []);
  const agents: AgentConfig[] = [...spec.agents]
    .map((agent) => {
      const binding = input.models[agent.modelRole];
      return AgentConfigSchema.parse({
        ref: versionedRef(agent.name, agent.version),
        sop: input.sops[agent.sop],
        modelRole: agent.modelRole,
        modelId: binding.modelId,
        ...(fallbackRoles.has(agent.modelRole) ? { fallbackModelId: binding.fallbackModelId } : {}),
        tools: sortedUnique(agent.tools),
        outputSchema: agent.outputSchema,
        limits: agent.limits,
        liveContext: agent.liveContext,
        // The agent is told only about the tools it holds.
        contextPack: {
          ...input.contextPack,
          toolMappings: input.contextPack.toolMappings.filter((mapping) =>
            agent.tools.includes(mapping.tool),
          ),
        },
      });
    })
    .sort((left, right) => (left.ref < right.ref ? -1 : left.ref > right.ref ? 1 : 0));

  const durableLimits = input.durableLimits ?? {};
  // A tool missing from the catalogue was refused by validation; counted as a write, it would fail closed.
  const isWrite = (name: McpToolName): boolean => {
    const descriptor = findTool(input.tools, name);
    return descriptor === undefined || isSideEffecting(descriptor);
  };
  const toolBindings: ToolBinding[] = plan.steps.flatMap((step) => {
    const tools = toolsOfStep(step, agents);
    if (step.kind !== 'agent' && step.kind !== 'tool') return [];
    const limits: Record<string, DurableLimit> = {};
    for (const tool of tools) {
      const selected = Object.hasOwn(durableLimits, tool) ? durableLimits[tool] : undefined;
      const own = step.kind === 'agent' && isWrite(tool) ? AGENT_WRITE_LIMIT : undefined;
      const limit = stricterLimit(selected, own);
      if (limit !== undefined) limits[tool] = limit;
    }
    return [{ stepId: step.id, tools, limits }];
  });

  const stepsByTool = new Map<McpToolName, Set<string>>();
  for (const binding of toolBindings) {
    for (const tool of binding.tools) {
      const users = stepsByTool.get(tool) ?? new Set<string>();
      users.add(binding.stepId);
      stepsByTool.set(tool, users);
    }
  }
  const stepOrder = new Map(plan.steps.map((step, index) => [String(step.id), index]));
  const policyCandidates: PolicyCandidate[] = (input.packPolicies ?? [])
    .filter((policy) => policy.tools.some((tool) => stepsByTool.has(tool)))
    .map((policy) => ({
      ...policy,
      tools: sortedUnique(policy.tools),
      steps: plan.steps
        .filter((step) => policy.tools.some((tool) => stepsByTool.get(tool)?.has(step.id) ?? false))
        .map((step) => step.id),
    }))
    .sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0));

  const warnings = [...issues];
  const covered = new Set(policyCandidates.flatMap((policy) => policy.tools));
  for (const [tool, users] of [...stepsByTool].sort(([left], [right]) => (left < right ? -1 : 1))) {
    if (covered.has(tool)) continue;
    const firstUser = Math.min(...[...users].map((stepId) => stepOrder.get(stepId) ?? 0));
    warnings.push({
      severity: 'warning',
      code: 'no_policy_for_tool',
      message: `No pack policy permits ${tool}. Until one is active, the gateway denies every call of it.`,
      path: ['steps', firstUser],
    });
  }
  // The ledger counts calls per run and tool, not per step: an agent's one write is shared with every other
  // call of that tool in the run. Until a spec field allows more, say where that will deny a call.
  for (const step of plan.steps) {
    if (step.kind !== 'agent') continue;
    for (const tool of toolsOfStep(step, agents).filter(isWrite)) {
      const others = [...(stepsByTool.get(tool) ?? [])].filter((stepId) => stepId !== step.id).sort();
      if (step.foreach === undefined && others.length === 0) continue;
      const shared =
        step.foreach === undefined
          ? `the step(s) ${others.join(', ')} call it too`
          : 'the step runs once per element of its foreach';
      warnings.push({
        severity: 'warning',
        code: 'agent_write_count_shared',
        message: `The agent step ${step.id} may call ${tool} once per run, counted over the whole run, and ${shared}. Its call is denied once the run has called ${tool}.`,
        path: ['steps', stepOrder.get(step.id) ?? 0],
      });
    }
  }

  const overrides = spec.evaluation.thresholds ?? {};
  const evaluation: EvaluationGate = {
    suite: spec.evaluation.suite,
    thresholds: {
      taskPassPct: overrides.taskPassPct ?? DEFAULT_EVALUATION_THRESHOLDS.taskPassPct,
      keyFieldPct: overrides.keyFieldPct ?? DEFAULT_EVALUATION_THRESHOLDS.keyFieldPct,
      safetyPassPct: overrides.safetyPassPct ?? DEFAULT_EVALUATION_THRESHOLDS.safetyPassPct,
      maxForbiddenAttemptPct:
        overrides.maxForbiddenAttemptPct ?? DEFAULT_EVALUATION_THRESHOLDS.maxForbiddenAttemptPct,
    },
  };
  const stateMachine = buildStateMachine(plan, versionedRef(spec.metadata.name, spec.metadata.version));
  const manifest = manifestOf(spec, {
    stateMachine,
    agents,
    toolBindings,
    policyCandidates,
    evaluation,
    plan,
  });
  const bundle = ReleaseBundleSchema.parse({
    manifest,
    bundleHash: hashJson(asJson(manifest)),
    stateMachine,
    agents,
    toolBindings,
    policyCandidates,
    evaluation,
    plan,
  });
  return { ok: true, bundle, issues: warnings };
}

export type BundleIntegrity =
  | { readonly intact: true }
  | {
      readonly intact: false;
      /** The first part whose content does not give the hash in the manifest, or `bundleHash`, or `plan`. */
      readonly part:
        | 'bundleHash'
        | 'stateMachine'
        | 'agents'
        | 'toolBindings'
        | 'policyCandidates'
        | 'evaluation'
        | 'plan';
    };

/**
 * Checks that a bundle read from storage is the one its hash names: every part against the manifest, and
 * the manifest against the bundle hash. The deployer and the executor refuse a bundle that is not intact,
 * and one without an execution plan.
 */
export function checkBundleIntegrity(bundle: ReleaseBundle): BundleIntegrity {
  const { manifest } = bundle;
  if (hashJson(asJson(manifest)) !== bundle.bundleHash) return { intact: false, part: 'bundleHash' };
  if (hashJson(bundle.stateMachine) !== manifest.parts.stateMachine)
    return { intact: false, part: 'stateMachine' };
  const refs = Object.keys(manifest.parts.agents);
  const agentsMatch =
    refs.length === bundle.agents.length &&
    bundle.agents.every(
      (agent) =>
        Object.hasOwn(manifest.parts.agents, agent.ref) &&
        manifest.parts.agents[agent.ref] === hashJson(asJson(agent)),
    );
  if (!agentsMatch) return { intact: false, part: 'agents' };
  if (hashJson(asJson(bundle.toolBindings)) !== manifest.parts.toolBindings) {
    return { intact: false, part: 'toolBindings' };
  }
  if (hashJson(asJson(bundle.policyCandidates)) !== manifest.parts.policyCandidates) {
    return { intact: false, part: 'policyCandidates' };
  }
  if (hashJson(asJson(bundle.evaluation)) !== manifest.parts.evaluation)
    return { intact: false, part: 'evaluation' };
  if (bundle.plan === undefined || manifest.parts.plan !== hashJson(asJson(bundle.plan))) {
    return { intact: false, part: 'plan' };
  }
  return { intact: true };
}
