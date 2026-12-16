import {
  type AgentDefinition,
  BUILT_IN_PORTS,
  type CompileIssue,
  type ContextPack,
  findTool,
  type JsonObject,
  type JsonValue,
  MAX_INLINE_STEPS,
  type ModelBinding,
  type ModelRole,
  type OntologyRule,
  parsePortRef,
  type Step,
  type ToolDescriptor,
  versionedRef,
  type WorkflowSpec,
} from '@bosun/contracts';
import { isSideEffecting, keyOnlyFields } from './action.ts';
import { checkBudget, type PriceTable, worstCaseCallCost } from './cost.ts';
import { MAX_DEADLINE_SECONDS, MAX_STEP_TIMEOUT_SECONDS } from './defaults.ts';
import { parseIsoDurationSeconds } from './duration.ts';
import {
  ExpressionError,
  type ExpressionNode,
  hasExpression,
  type PathReference,
  parseTemplate,
  referencesOf,
  stringsIn,
  TEXT_FREE_FUNCTIONS,
  type TemplatePart,
} from './expressions.ts';
import { checkSchemaSupported, validateJsonSchema } from './json-schema.ts';
import { FREIGHT_RULES, possiblePorts, type RuleDefinition, type RuleRegistry } from './rules.ts';
import { describeError } from './step-errors.ts';

/**
 * Semantic validation of a Workflow Spec: everything the Zod schema cannot see because it needs a second
 * document (the tool catalogue, the SOP texts, the pinned ontology version) or the spec as a whole.
 *
 * It is a compile gate (§10.2: closed). An issue of severity `error` stops compilation; a `warning` is shown
 * to the author. Every issue carries the path of the place in the spec to change.
 */

export interface ValidationContext {
  /** The tools that exist on the tenant's gateway. */
  readonly tools: readonly ToolDescriptor[];
  /** SOP path, as written in an agent definition, to its text. */
  readonly sops: Readonly<Record<string, string>>;
  /** The approved part of the pinned ontology version. */
  readonly contextPack: ContextPack;
  /** The rule implementations. Defaults to the freight pack's. */
  readonly rules?: RuleRegistry;
  /** With prices and models, the budget is compared with the dearest single agent step. */
  readonly prices?: PriceTable;
  readonly models?: Readonly<Record<ModelRole, ModelBinding>>;
}

type Path = CompileIssue['path'];

/** True when at least one issue blocks compilation. */
export function hasErrors(issues: readonly CompileIssue[]): boolean {
  return issues.some((issue) => issue.severity === 'error');
}

/** The ports a later step may select on with `when`, by the kind of the step it names. */
function selectablePorts(step: Step): readonly string[] {
  if (step.kind === 'rule') return step.ports;
  if (step.kind === 'approval') return [BUILT_IN_PORTS.approved, BUILT_IN_PORTS.rejected];
  return [];
}

function isObject(value: JsonValue | undefined): value is JsonObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Strongly connected components with more than one step, or a step that depends on itself. */
function findCycles(
  edges: ReadonlyMap<number, ReadonlySet<number>>,
  size: number,
): readonly (readonly number[])[] {
  const index = new Map<number, number>();
  const low = new Map<number, number>();
  const onStack = new Set<number>();
  const stack: number[] = [];
  const cycles: number[][] = [];
  let counter = 0;

  const visit = (node: number): void => {
    index.set(node, counter);
    low.set(node, counter);
    counter += 1;
    stack.push(node);
    onStack.add(node);
    for (const target of edges.get(node) ?? []) {
      if (!index.has(target)) {
        visit(target);
        low.set(node, Math.min(low.get(node) ?? 0, low.get(target) ?? 0));
      } else if (onStack.has(target)) {
        low.set(node, Math.min(low.get(node) ?? 0, index.get(target) ?? 0));
      }
    }
    if (low.get(node) !== index.get(node)) return;
    const component: number[] = [];
    for (;;) {
      const member = stack.pop();
      if (member === undefined) break;
      onStack.delete(member);
      component.push(member);
      if (member === node) break;
    }
    if (component.length > 1 || (edges.get(node)?.has(node) ?? false))
      cycles.push(component.sort((a, b) => a - b));
  };
  for (let node = 0; node < size; node += 1) if (!index.has(node)) visit(node);
  return cycles;
}

const EXPRESSION_ISSUE_CODES = {
  syntax: 'expression_syntax',
  unknown_root: 'expression_unknown_root',
  unknown_function: 'expression_unknown_function',
  arity: 'expression_arity',
  unknown_path: 'expression_unknown_path',
  type: 'expression_type',
} as const;

export function validateWorkflow(spec: WorkflowSpec, context: ValidationContext): CompileIssue[] {
  const issues: CompileIssue[] = [];
  const error = (code: string, message: string, path: Path): void => {
    issues.push({ severity: 'error', code, message, path });
  };
  const warning = (code: string, message: string, path: Path): void => {
    issues.push({ severity: 'warning', code, message, path });
  };
  const registry = context.rules ?? FREIGHT_RULES;
  const { steps } = spec;

  /** Seconds of a duration, or `undefined` after reporting why it cannot be used. */
  const duration = (text: string, path: Path): number | undefined => {
    try {
      const seconds = parseIsoDurationSeconds(text);
      if (seconds > 0) return seconds;
      error('invalid_duration', `The duration "${text}" must be longer than zero.`, path);
    } catch (thrown) {
      error('invalid_duration', describeError(thrown), path);
    }
    return undefined;
  };

  // --- The spec as a whole ---------------------------------------------------------------------------

  if (steps.length > MAX_INLINE_STEPS) {
    error(
      'too_many_steps',
      `A workflow has at most ${MAX_INLINE_STEPS} steps; this one has ${steps.length}.`,
      ['steps'],
    );
  }
  if (context.contextPack.ontologyVersion !== spec.ontology) {
    error(
      'ontology_mismatch',
      `The spec pins ${spec.ontology}, but the context pack was built from ${context.contextPack.ontologyVersion}.`,
      ['ontology'],
    );
  }
  if (spec.evaluation === undefined) {
    // The promotion gate is part of the bundle; a version without a suite could never be promoted.
    error('missing_evaluation', 'The spec must name the evaluation suite that guards its promotion.', [
      'evaluation',
    ]);
  }
  const deadlineSeconds = duration(spec.budget.deadline, ['budget', 'deadline']);
  if (deadlineSeconds !== undefined && deadlineSeconds > MAX_DEADLINE_SECONDS) {
    error('deadline_too_long', 'A run cannot last longer than one year.', ['budget', 'deadline']);
  }

  const indexById = new Map<string, number>();
  steps.forEach((step, index) => {
    if (indexById.has(step.id)) {
      error('duplicate_step_id', `The step id "${step.id}" is used more than once.`, ['steps', index, 'id']);
    } else {
      indexById.set(step.id, index);
    }
  });

  // --- Agents ----------------------------------------------------------------------------------------

  const agents = new Map<string, AgentDefinition>();
  spec.agents.forEach((agent, index) => {
    const ref = versionedRef(agent.name, agent.version);
    const at: Path = ['agents', index];
    if (agents.has(ref)) error('duplicate_agent', `The agent ${ref} is defined more than once.`, at);
    else agents.set(ref, agent);

    const sop = Object.hasOwn(context.sops, agent.sop) ? context.sops[agent.sop] : undefined;
    if (sop === undefined || sop.trim() === '') {
      error('missing_sop', `No SOP text was supplied for "${agent.sop}".`, [...at, 'sop']);
    }

    agent.tools.forEach((name, toolIndex) => {
      const tool = findTool(context.tools, name);
      const toolAt: Path = [...at, 'tools', toolIndex];
      if (tool === undefined) {
        error('unknown_tool', `The tool ${name} does not exist on the gateway.`, toolAt);
      } else if (tool.risk !== 'read' && tool.risk !== 'low') {
        // §6.4: every monetary, destructive, external or system-of-record write is a deterministic step.
        error(
          `agent_holds_${tool.risk}_tool`,
          `An agent may call only reads and low-risk writes. ${name} is "${tool.risk}": the agent proposes it and a tool step executes it.`,
          toolAt,
        );
      } else if (tool.risk === 'low' && tool.idempotency.mode === 'none') {
        error(
          'agent_tool_not_idempotent',
          `An agent may call a write only if a repeat is safe. ${name} has no idempotency key.`,
          toolAt,
        );
      }
    });
    if (new Set(agent.tools).size !== agent.tools.length) {
      warning('duplicate_tool', `The agent ${ref} lists a tool more than once.`, [...at, 'tools']);
    }
    if (agent.tools.length > 0 && agent.limits.maxToolCalls === 0) {
      error('agent_limits_inconsistent', `The agent ${ref} has tools and may make no tool call.`, [
        ...at,
        'limits',
        'maxToolCalls',
      ]);
    }
    if (agent.tools.length === 0 && agent.limits.maxToolCalls > 0) {
      warning('agent_limits_inconsistent', `The agent ${ref} has no tools; maxToolCalls has no effect.`, [
        ...at,
        'limits',
        'maxToolCalls',
      ]);
    }
    for (const problem of checkSchemaSupported(agent.outputSchema)) {
      error(
        'output_schema_unsupported',
        `The output schema of ${ref} cannot be enforced at ${problem.path}: ${problem.message}.`,
        [...at, 'outputSchema'],
      );
    }
    if (!steps.some((step) => step.kind === 'agent' && step.agent === ref)) {
      warning('unused_agent', `No step uses the agent ${ref}.`, at);
    }
    if (context.prices !== undefined && context.models !== undefined) {
      try {
        const worst = worstCaseCallCost(
          context.prices,
          context.models[agent.modelRole].modelId,
          agent.limits.maxTokens,
        );
        const fits = checkBudget({
          budgetUsdCents: spec.budget.maxCostUsdCents,
          spentMicroUsd: 0,
          nextMicroUsd: worst,
        });
        if (!fits.ok) {
          warning(
            'budget_below_worst_case',
            `The agent ${ref} alone may cost ${worst} micro-USD, more than the run's budget of ${spec.budget.maxCostUsdCents} cents.`,
            ['budget', 'maxCostUsdCents'],
          );
        }
      } catch (thrown) {
        warning(
          'budget_not_checked',
          `The budget could not be compared with ${ref}: ${describeError(thrown)}`,
          ['budget', 'maxCostUsdCents'],
        );
      }
    }
  });

  // --- Dependencies between steps --------------------------------------------------------------------

  /** Parses the expressions of one string; reports a fault and returns no references. */
  const parse = (text: string, path: Path): readonly PathReference[] => {
    if (!hasExpression(text)) return [];
    try {
      return referencesOf(text);
    } catch (thrown) {
      if (thrown instanceof ExpressionError) error(EXPRESSION_ISSUE_CODES[thrown.kind], thrown.message, path);
      else error('expression_syntax', describeError(thrown), path);
      return [];
    }
  };

  interface Located {
    readonly reference: PathReference;
    readonly path: Path;
    readonly inCompensation: boolean;
  }
  const referencesByStep: Located[][] = steps.map((step, index) => {
    const located: Located[] = [];
    const add = (value: JsonValue | undefined, base: Path, inCompensation: boolean): void => {
      if (value === undefined) return;
      for (const found of stringsIn(value, [])) {
        const path: Path = [...base, ...found.path];
        for (const reference of parse(found.text, path)) located.push({ reference, path, inCompensation });
      }
    };
    add(step.foreach, ['steps', index, 'foreach'], false);
    add(step.input, ['steps', index, 'input'], false);
    if (step.kind === 'tool' && step.compensate !== undefined && step.compensate !== 'none') {
      add(step.compensate.input, ['steps', index, 'compensate', 'input'], true);
    }
    return located;
  });

  const referencedStep = (reference: PathReference): string | undefined => {
    const [first] = reference.segments;
    return reference.root === 'steps' && typeof first === 'string' ? first : undefined;
  };

  const edges = new Map<number, Set<number>>();
  steps.forEach((step, index) => {
    const targets = new Set<number>();
    if (step.when !== undefined) {
      const target = indexById.get(parsePortRef(step.when).stepId);
      if (target !== undefined) targets.add(target);
    }
    for (const { reference, inCompensation } of referencesByStep[index] ?? []) {
      const id = referencedStep(reference);
      const target = id === undefined ? undefined : indexById.get(id);
      // A compensation runs after its own step, so it may read that step's output.
      if (target !== undefined && !(inCompensation && target === index)) targets.add(target);
    }
    edges.set(index, targets);
  });
  const inCycle = new Set<number>();
  for (const cycle of findCycles(edges, steps.length)) {
    const names = cycle.map((member) => steps[member]?.id ?? '?').join(', ');
    for (const member of cycle) {
      inCycle.add(member);
      error('dependency_cycle', `These steps depend on each other in a circle: ${names}.`, ['steps', member]);
    }
  }

  // --- Guards and reachability -----------------------------------------------------------------------

  /** The `when` conditions that must all hold for a step to run: its own and those of the step it names. */
  const guards: Set<string>[] = [];
  const reachable: boolean[] = [];
  steps.forEach((step, index) => {
    const guard = new Set<string>();
    let canRun = !inCycle.has(index);
    if (step.when !== undefined) {
      const at: Path = ['steps', index, 'when'];
      const { stepId, port } = parsePortRef(step.when);
      const targetIndex = indexById.get(stepId);
      const target = targetIndex === undefined ? undefined : steps[targetIndex];
      if (targetIndex === undefined || target === undefined) {
        error('unknown_step', `"${step.when}" names a step that does not exist.`, at);
        canRun = false;
      } else if (targetIndex >= index) {
        if (!inCycle.has(index)) {
          error(
            'forward_reference',
            `"${step.when}" names a step that has not run yet when this one is reached.`,
            at,
          );
        }
        canRun = false;
      } else if (target.foreach !== undefined) {
        error(
          'port_of_foreach_step',
          `"${stepId}" runs once per element, so it has no single port to select on.`,
          at,
        );
        canRun = false;
      } else if (!selectablePorts(target).includes(port)) {
        const known = selectablePorts(target);
        error(
          'unknown_port',
          known.length === 0
            ? `The step "${stepId}" has no ports to select on.`
            : `The step "${stepId}" has no port "${port}". It has: ${known.join(', ')}.`,
          at,
        );
        canRun = false;
      } else {
        guard.add(step.when);
        for (const inherited of guards[targetIndex] ?? []) guard.add(inherited);
        const producible =
          target.kind !== 'rule' ||
          target.rules.some((iri) => !registry.has(iri)) ||
          possiblePorts(target.rules.flatMap((iri) => registry.get(iri) ?? [])).includes(port);
        if (reachable[targetIndex] === false || !producible) {
          error(
            'unreachable_step',
            producible
              ? `This step can never run: the step "${stepId}" it depends on can never run.`
              : `This step can never run: no rule of "${stepId}" leaves through "${port}".`,
            ['steps', index],
          );
          canRun = false;
        }
      }
    }
    guards.push(guard);
    reachable.push(canRun);
  });

  // --- Steps -----------------------------------------------------------------------------------------

  /** The names a `steps.<id>.<name>` path may start with, when the step's output is known. */
  const knownOutputs = (step: Step): { names: readonly string[]; closed: boolean } | undefined => {
    if (step.kind === 'rule') {
      const definitions = step.rules.map((iri) => registry.get(iri));
      if (definitions.some((definition) => definition === undefined)) return undefined;
      return { names: definitions.flatMap((definition) => definition?.outputs ?? []), closed: true };
    }
    if (step.kind === 'approval') return { names: ['decision', 'approvalId'], closed: true };
    if (step.kind === 'agent') {
      const schema = agents.get(step.agent)?.outputSchema;
      if (schema === undefined || !isObject(schema.properties)) return undefined;
      return { names: Object.keys(schema.properties), closed: schema.additionalProperties === false };
    }
    return undefined;
  };

  const checkReference = (index: number, located: Located, options: { item: boolean }): void => {
    const { reference, path, inCompensation } = located;
    const step = steps[index];
    if (step === undefined) return;
    if (reference.root === 'item' && !options.item) {
      error('item_outside_foreach', '"item" exists only in a step that has a foreach.', path);
    }
    if (reference.root === 'result' && !inCompensation) {
      error('result_outside_compensation', '"result" exists only in the input of a compensation.', path);
    }
    if (reference.root !== 'steps') return;

    const id = referencedStep(reference);
    if (id === undefined) {
      error(
        'expression_unknown_path',
        '"steps" must be followed by a step id, as in steps.extract.shipmentRef.',
        path,
      );
      return;
    }
    const targetIndex = indexById.get(id);
    const target = targetIndex === undefined ? undefined : steps[targetIndex];
    if (targetIndex === undefined || target === undefined) {
      error('unknown_step_reference', `The expression reads "steps.${id}", and no step has that id.`, path);
      return;
    }
    if (targetIndex === index && !inCompensation) {
      error('self_reference', `The step "${id}" reads its own output.`, path);
      return;
    }
    if (targetIndex > index) {
      if (!inCycle.has(index)) {
        error(
          'forward_reference',
          `The step "${id}" has not run yet when this expression is resolved.`,
          path,
        );
      }
      return;
    }
    if (targetIndex < index && !reference.optional) {
      const own = guards[index] ?? new Set<string>();
      const missing = [...(guards[targetIndex] ?? [])].filter((condition) => !own.has(condition));
      if (missing.length > 0) {
        error(
          'reference_to_skipped_step',
          `The step "${id}" runs only when ${missing.join(' and ')}; this step also runs otherwise, and the expression would then not resolve. Give this step the same "when", or wrap the path in default().`,
          path,
        );
      }
    }
    const [, second] = reference.segments;
    if (target.foreach !== undefined) {
      if (typeof second === 'string') {
        error(
          'reference_into_foreach_output',
          `The step "${id}" runs once per element; its output is a list. Read an element with steps.${id}[0].`,
          path,
        );
      }
      return;
    }
    const outputs = knownOutputs(target);
    if (outputs !== undefined && typeof second === 'string' && !outputs.names.includes(second)) {
      const message = `The step "${id}" has no output "${second}". It has: ${outputs.names.join(', ') || 'none'}.`;
      if (outputs.closed && !reference.optional) error('unknown_output', message, path);
      else warning('unknown_output', message, path);
    }
  };

  /** `keyOnly`: business key fields the tool does not take; they feed the key and are never sent (action.ts). */
  const checkToolInput = (
    tool: ToolDescriptor,
    input: JsonObject,
    at: Path,
    keyOnly: readonly string[] = [],
  ): void => {
    const schema = tool.inputSchema;
    const properties = isObject(schema.properties) ? schema.properties : {};
    const { keyArgument } = tool.idempotency;
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const name of required) {
      if (typeof name === 'string' && name !== keyArgument && !Object.hasOwn(input, name)) {
        error('tool_input_missing', `The input of ${tool.mcpName} needs "${name}".`, at);
      }
    }
    for (const name of Object.keys(input)) {
      const value = input[name];
      if (value === undefined || keyOnly.includes(name)) continue;
      if (name === keyArgument) {
        warning(
          'key_argument_overwritten',
          `"${name}" is set by the platform; the value written here is replaced.`,
          [...at, name],
        );
        continue;
      }
      const property = Object.hasOwn(properties, name) ? properties[name] : undefined;
      if (property === undefined) {
        if (schema.additionalProperties === false) {
          error('tool_input_unknown', `${tool.mcpName} has no argument "${name}".`, [...at, name]);
        }
        continue;
      }
      // A value without an expression is final, so it can be held against the argument's schema now.
      const literal = stringsIn(value).every((found) => !hasExpression(found.text));
      if (literal && isObject(property)) {
        const checked = validateJsonSchema(property, value);
        if (!checked.valid) {
          error(
            'tool_input_invalid',
            `"${name}" of ${tool.mcpName} ${checked.errors.map((problem) => problem.message).join('; ')}.`,
            [...at, name],
          );
        }
      }
    }
  };

  const checkApprovalRouting = (
    routing: { role: string; expires: string; escalateTo?: string | undefined },
    at: Path,
  ): void => {
    const expires = duration(routing.expires, [...at, 'expires']);
    if (routing.escalateTo === routing.role) {
      warning('escalation_same_role', 'The request escalates to the role that already let it expire.', [
        ...at,
        'escalateTo',
      ]);
    }
    const stages = routing.escalateTo === undefined ? 1 : 2;
    if (expires !== undefined && deadlineSeconds !== undefined && expires * stages > deadlineSeconds) {
      warning('approval_outlives_deadline', 'The run reaches its deadline before this approval can expire.', [
        ...at,
        'expires',
      ]);
    }
  };

  const ruleElement = (iri: string): OntologyRule | undefined => {
    const element = context.contextPack.elements.find((candidate) => candidate.iri === iri);
    return element !== undefined && element.kind === 'rule' && element.review.state === 'approved'
      ? element
      : undefined;
  };

  steps.forEach((step, index) => {
    const at: Path = ['steps', index];
    for (const located of referencesByStep[index] ?? []) {
      const inForeach = located.path[2] === 'foreach';
      checkReference(index, located, { item: step.foreach !== undefined && !inForeach });
    }

    if (step.timeout !== undefined) {
      const seconds = duration(step.timeout, [...at, 'timeout']);
      if (step.kind === 'approval') {
        warning(
          'timeout_ignored',
          'An approval step waits for as long as its approval says; "timeout" has no effect.',
          [...at, 'timeout'],
        );
      } else if (seconds !== undefined && seconds > MAX_STEP_TIMEOUT_SECONDS) {
        error(
          'timeout_too_long',
          `One attempt of a step lasts at most ${MAX_STEP_TIMEOUT_SECONDS} seconds.`,
          [...at, 'timeout'],
        );
      } else if (seconds !== undefined && deadlineSeconds !== undefined && seconds > deadlineSeconds) {
        error('timeout_exceeds_deadline', "The step's time-out is longer than the run's deadline.", [
          ...at,
          'timeout',
        ]);
      }
    }

    switch (step.kind) {
      case 'agent':
        if (!agents.has(step.agent)) {
          error('unknown_agent', `The spec defines no agent ${step.agent}.`, [...at, 'agent']);
        }
        break;

      case 'approval':
        checkApprovalRouting(step.approval, [...at, 'approval']);
        if (step.foreach !== undefined) {
          error('approval_in_foreach', 'An approval step asks once; it cannot have a foreach.', [
            ...at,
            'foreach',
          ]);
        }
        if (!steps.some((later) => later.when !== undefined && parsePortRef(later.when).stepId === step.id)) {
          warning(
            'approval_not_consulted',
            `No later step selects on "${step.id}.approved" or "${step.id}.rejected", so the decision changes nothing.`,
            at,
          );
        }
        break;

      case 'rule': {
        const definitions: RuleDefinition[] = [];
        const outputOwner = new Map<string, string>();
        step.rules.forEach((iri, ruleIndex) => {
          const ruleAt: Path = [...at, 'rules', ruleIndex];
          if (step.rules.indexOf(iri) !== ruleIndex)
            error('duplicate_rule', `The rule ${iri} is listed twice.`, ruleAt);
          const definition = registry.get(iri);
          if (definition === undefined) {
            error('unknown_rule', `No implementation exists for the rule ${iri}.`, ruleAt);
            return;
          }
          definitions.push(definition);
          const element = ruleElement(iri);
          if (element === undefined) {
            error('rule_not_in_ontology', `${iri} is not an approved rule of ${spec.ontology}.`, ruleAt);
          } else {
            const problem = definition.checkParameters(element.parameters);
            if (problem !== undefined) {
              error(
                'rule_parameters_invalid',
                `The parameters of ${iri} in ${spec.ontology} are not usable: ${problem}.`,
                ruleAt,
              );
            }
          }
          for (const name of definition.inputs) {
            if (!Object.hasOwn(step.input ?? {}, name)) {
              error('rule_input_missing', `The rule ${iri} needs "${name}" in the step input.`, [
                ...at,
                'input',
              ]);
            }
          }
          for (const name of definition.outputs) {
            const owner = outputOwner.get(name);
            if (owner !== undefined && owner !== iri) {
              error('rule_output_conflict', `${owner} and ${iri} both write the output "${name}".`, ruleAt);
            }
            outputOwner.set(name, iri);
          }
        });
        step.ports.forEach((port, portIndex) => {
          if (step.ports.indexOf(port) !== portIndex) {
            error('duplicate_port', `The port "${port}" is declared twice.`, [...at, 'ports', portIndex]);
          }
        });
        if (definitions.length === step.rules.length) {
          const possible = possiblePorts(definitions);
          for (const port of possible) {
            if (!step.ports.includes(port)) {
              error(
                'rule_port_not_declared',
                `The rules of this step can leave through "${port}", which is not declared.`,
                [...at, 'ports'],
              );
            }
          }
          step.ports.forEach((port, portIndex) => {
            if (!possible.includes(port)) {
              warning('port_never_produced', `No rule of this step leaves through "${port}".`, [
                ...at,
                'ports',
                portIndex,
              ]);
            }
          });
        }
        break;
      }

      case 'tool': {
        const tool = findTool(context.tools, step.tool);
        if (tool === undefined) {
          error('unknown_tool', `The tool ${step.tool} does not exist on the gateway.`, [...at, 'tool']);
          break;
        }
        // Only a write has a business key, so only a write may carry a field the tool does not take.
        const keyFields = isSideEffecting(tool) ? (step.idempotency?.key ?? []) : [];
        checkToolInput(tool, step.input ?? {}, [...at, 'input'], keyOnlyFields(tool, keyFields));
        if (step.risk !== undefined && step.risk !== tool.risk) {
          error(
            'risk_mismatch',
            `The spec says ${step.tool} is "${step.risk}"; the catalogue says "${tool.risk}".`,
            [...at, 'risk'],
          );
        }
        if (step.onDeny?.action === 'approval') checkApprovalRouting(step.onDeny, [...at, 'onDeny']);

        if (!isSideEffecting(tool)) {
          for (const field of ['idempotency', 'compensate'] as const) {
            if (step[field] !== undefined) {
              warning('ignored_on_read', `${step.tool} is a read; "${field}" has no effect.`, [...at, field]);
            }
          }
          break;
        }

        if (step.risk === undefined) {
          warning(
            'risk_not_stated',
            `${step.tool} is "${tool.risk}"; state the risk so that a reviewer sees it.`,
            at,
          );
        }
        if (step.idempotency === undefined) {
          error(
            'missing_idempotency',
            `${step.tool} is a write; the step must state its idempotency mode.`,
            at,
          );
        } else {
          if (step.idempotency.mode !== tool.idempotency.mode) {
            error(
              'idempotency_mode_mismatch',
              `The spec says "${step.idempotency.mode}"; ${step.tool} is "${tool.idempotency.mode}" in the catalogue.`,
              [...at, 'idempotency', 'mode'],
            );
          }
          (step.idempotency.key ?? []).forEach((field, fieldIndex) => {
            if (field === tool.idempotency.keyArgument || !Object.hasOwn(step.input ?? {}, field)) {
              error(
                'idempotency_key_field_missing',
                `The key field "${field}" is not a field of the step input.`,
                [...at, 'idempotency', 'key', fieldIndex],
              );
            }
          });
        }

        if (step.compensate === undefined) {
          error(
            'no_compensation',
            `${step.tool} is a write; state the call that undoes it, or "compensate: none" if nothing can.`,
            at,
          );
        } else if (step.compensate !== 'none') {
          const undo = findTool(context.tools, step.compensate.tool);
          const undoAt: Path = [...at, 'compensate'];
          if (undo === undefined) {
            error('unknown_tool', `The tool ${step.compensate.tool} does not exist on the gateway.`, [
              ...undoAt,
              'tool',
            ]);
          } else {
            if (!isSideEffecting(undo) || undo.idempotency.keyArgument === undefined) {
              error(
                'compensation_not_idempotent',
                `${undo.mcpName} cannot undo a write: a compensation must be a write that takes an idempotency key.`,
                [...undoAt, 'tool'],
              );
            }
            checkToolInput(undo, step.compensate.input, [...undoAt, 'input']);
            if (tool.compensation !== undefined && tool.compensation !== undo.mcpName) {
              warning(
                'compensation_differs_from_catalogue',
                `The catalogue names ${tool.compensation} as the call that undoes ${step.tool}.`,
                [...undoAt, 'tool'],
              );
            }
          }
        }

        if (tool.risk === 'monetary') {
          if (step.onDeny === undefined) {
            error(
              'monetary_without_on_deny',
              `${step.tool} moves money; the step must say what happens when policy denies it.`,
              at,
            );
          }
          const amountField = tool.monetary?.amountField;
          const fromAgent = (referencesByStep[index] ?? []).find((located) => {
            const id = referencedStep(located.reference);
            const source = id === undefined ? undefined : steps[indexById.get(id) ?? -1];
            return located.path[2] === 'input' && located.path[3] === amountField && source?.kind === 'agent';
          });
          if (fromAgent !== undefined) {
            error(
              'amount_from_agent',
              `The amount of ${step.tool} must come from a rule or the system of record, never from an agent's output.`,
              fromAgent.path,
            );
          }
        }
        break;
      }
    }
  });

  // --- Rule of Two (§6.4, §9.3 layer 2) --------------------------------------------------------------
  //
  // An agent whose input may carry untrusted text holds no tool that changes state. Untrusted is the trigger
  // payload (it comes from outside the company), the output of an agent step that read untrusted text, and a
  // rule output that copies text from an untrusted input (`RuleDefinition.textSources`). A tool step's result
  // is the system of record's data and an approval step's decision is the platform's, so both are trusted. A
  // function in TEXT_FREE_FUNCTIONS yields no text, whatever it reads.
  //
  // An agent's own tool call cannot be approval-gated: an approval binds to the hash of one action, and the
  // agent's call does not exist when its step starts. A write that needs a gate is therefore a tool step.

  interface Untrusted {
    /** Where the text enters the step. */
    readonly path: Path;
    /** The top-level input key it enters through. */
    readonly key: string | number | undefined;
    readonly why: string;
  }
  /** Per step, in step order: where untrusted text enters its input. */
  const untrusted: (readonly Untrusted[])[] = [];
  /** Per step with a foreach: why its `item` is untrusted, if it is. */
  const itemWhy: (string | undefined)[] = [];

  const pathText = (root: string, segments: readonly (string | number)[]): string =>
    segments.reduce<string>(
      (text, segment) => (typeof segment === 'number' ? `${text}[${segment}]` : `${text}.${segment}`),
      root,
    );

  /** Why `steps.<id>[.<output>]`, read in step `index`, may carry untrusted text; `undefined` if it cannot. */
  const stepOutputWhy = (index: number, segments: readonly (string | number)[]): string | undefined => {
    const [id, output] = segments;
    const targetIndex = typeof id === 'string' ? indexById.get(id) : undefined;
    const target = targetIndex === undefined ? undefined : steps[targetIndex];
    if (targetIndex === undefined || target === undefined || targetIndex >= index) {
      // Reported above as an unknown, forward or self reference; counted as untrusted all the same.
      return `"${pathText('steps', segments.slice(0, 1))}", which is not an earlier step`;
    }
    if (target.kind === 'tool' || target.kind === 'approval') return undefined;
    const entering = untrusted[targetIndex] ?? [];
    const [first] = entering;
    if (first === undefined) return undefined;
    if (target.kind === 'agent') return `the output of the agent step "${id}", which reads ${first.why}`;

    // A rule step: an output is as trusted as the inputs it copies text from.
    const definitions = target.rules.map((iri) => registry.get(iri));
    if (definitions.some((definition) => definition === undefined)) {
      return `the output of the rule step "${id}", which has a rule without an implementation`;
    }
    const names =
      typeof output === 'string' ? [output] : definitions.flatMap((definition) => definition?.outputs ?? []);
    for (const name of names) {
      const owner = definitions.find((definition) => definition?.outputs.includes(name) ?? false);
      // An output no rule declares, or a rule that does not say what it copies, copies every input.
      const sources = owner?.textSources === undefined ? undefined : (owner.textSources[name] ?? []);
      const copied = entering.find(
        (entry) => sources === undefined || (typeof entry.key === 'string' && sources.includes(entry.key)),
      );
      if (copied !== undefined) return `"steps.${id}.${name}", which copies text from ${copied.why}`;
    }
    return undefined;
  };

  const nodeWhy = (node: ExpressionNode, index: number): string | undefined => {
    if (node.type === 'literal') return undefined;
    if (node.type === 'call') {
      if (TEXT_FREE_FUNCTIONS.has(node.name)) return undefined;
      for (const argument of node.args) {
        const why = nodeWhy(argument, index);
        if (why !== undefined) return why;
      }
      return undefined;
    }
    const segments = node.segments.map((segment) => ('key' in segment ? segment.key : segment.index));
    switch (node.root) {
      case 'trigger':
        return `"${pathText('trigger', segments)}", which comes from outside the company`;
      case 'item': {
        const why = itemWhy[index];
        return why === undefined ? undefined : `"item", an element of ${why}`;
      }
      case 'result':
        // The answer to the step's own write: the system of record's data.
        return undefined;
      case 'steps':
        return stepOutputWhy(index, segments);
    }
  };

  /** Why the expressions of one string may yield untrusted text, first reason first. */
  const whysIn = (text: string, index: number): string[] => {
    if (!hasExpression(text)) return [];
    let parts: readonly TemplatePart[];
    try {
      parts = parseTemplate(text);
    } catch {
      // Reported above, and the issue stops compilation.
      return [];
    }
    return parts.flatMap((part) => {
      const why = part.type === 'expression' ? nodeWhy(part.node, index) : undefined;
      return why === undefined ? [] : [why];
    });
  };

  steps.forEach((step, index) => {
    if (step.foreach !== undefined) itemWhy[index] = whysIn(step.foreach, index)[0];
    const entering: Untrusted[] = [];
    for (const found of stringsIn(step.input ?? {})) {
      const [why] = whysIn(found.text, index);
      if (why !== undefined) {
        entering.push({ path: ['steps', index, 'input', ...found.path], key: found.path[0], why });
      }
    }
    untrusted[index] = entering;

    if (step.kind !== 'agent') return;
    const agent = agents.get(step.agent);
    const [first] = entering;
    if (agent === undefined || first === undefined) return;
    const writes = agent.tools.filter((name) => {
      const tool = findTool(context.tools, name);
      return tool !== undefined && isSideEffecting(tool);
    });
    if (writes.length === 0) return;
    const more = entering.length > 1 ? ` (and in ${entering.length - 1} more place(s) of its input)` : '';
    error(
      'rule_of_two_violation',
      `The agent ${step.agent} holds a tool that changes state (${writes.join(', ')}), and this step gives it untrusted content: ${first.why}${more}. An agent that reads untrusted content may hold only reads (Rule of Two, §6.4). Give it only typed fields from rules and the system of record, or take the write out of the agent into a tool step, where policy and an approval can gate it.`,
      first.path,
    );
  });

  // --- Order of writes -------------------------------------------------------------------------------

  const writes = steps.flatMap((step, index) => {
    const tool = step.kind === 'tool' ? findTool(context.tools, step.tool) : undefined;
    return step.kind === 'tool' && tool !== undefined && isSideEffecting(tool) ? [{ step, index }] : [];
  });
  for (const { step, index } of writes) {
    const laterReversible = writes.some(
      (other) =>
        other.index > index && other.step.compensate !== undefined && other.step.compensate !== 'none',
    );
    if (step.compensate === 'none' && laterReversible) {
      warning(
        'irreversible_before_reversible',
        `"${step.id}" cannot be undone and runs before a write that can. If a later step fails, its effect stays. Put it after the reversible steps.`,
        ['steps', index, 'compensate'],
      );
    }
  }

  return issues;
}
