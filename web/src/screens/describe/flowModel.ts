import type { CompileIssue, Step, WorkflowSpec } from '@bosun/contracts';
import type { FlowStep } from '../../ui/Flow.tsx';
import { toolLabel } from '../../ui/format.ts';

/** The step an issue is about, from its path into the spec. Issues about an agent point at the steps that use it. */
export function stepsOfIssue(spec: WorkflowSpec, issue: CompileIssue): string[] {
  const [root, index] = issue.path;
  if (typeof index !== 'number') {
    return [];
  }
  if (root === 'steps') {
    const step = spec.steps[index];
    return step === undefined ? [] : [step.id];
  }
  if (root === 'agents') {
    const agent = spec.agents[index];
    if (agent === undefined) {
      return [];
    }
    const ref = `${agent.name}@${agent.version}`;
    return spec.steps.filter((step) => step.kind === 'agent' && step.agent === ref).map((step) => step.id);
  }
  return [];
}

function detailOf(step: Step): string {
  switch (step.kind) {
    case 'agent':
      return step.agent;
    case 'tool':
      return toolLabel(step.tool);
    case 'rule':
      return step.rules.length === 1 ? '1 rule' : `${step.rules.length} rules`;
    case 'approval':
      return `by ${step.approval.role}`;
  }
}

/** The spec as the drawing needs it: one entry per step, with the worst finding on it. */
export function toFlowSteps(spec: WorkflowSpec, issues: readonly CompileIssue[]): FlowStep[] {
  const worst = new Map<string, 'error' | 'warning'>();
  for (const issue of issues) {
    for (const id of stepsOfIssue(spec, issue)) {
      if (issue.severity === 'error' || !worst.has(id)) {
        worst.set(id, issue.severity);
      }
    }
  }
  return spec.steps.map((step) => ({
    id: step.id,
    kind: step.kind,
    detail: detailOf(step),
    when: step.when,
    repeats: step.foreach !== undefined,
    asksPerson: step.kind === 'approval' || (step.kind === 'tool' && step.onDeny?.action === 'approval'),
    issue: worst.get(step.id),
  }));
}

/** Replaces one step of a spec, leaving the rest untouched. */
export function withStep(spec: WorkflowSpec, step: Step): WorkflowSpec {
  return { ...spec, steps: spec.steps.map((current) => (current.id === step.id ? step : current)) };
}
