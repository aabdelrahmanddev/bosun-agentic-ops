import { describe, expect, it } from 'vitest';
import {
  compileWorkflow,
  evaluateExpression,
  evaluateGraph,
  isValidContainerNumber,
  iso6346CheckDigit,
  resolveTemplates,
  runValidationRules,
  validateWorkflow,
  type NodeState,
  type WorkflowDefinition,
} from '../src';

const def = (): WorkflowDefinition => ({
  schemaVersion: 1,
  nodes: [
    { id: 'start', type: 'trigger.manual', name: 'Start', config: {} },
    { id: 'check', type: 'logic.condition', name: 'Big?', config: { left: '{{ trigger.amount }}', operator: '>', right: 100 } },
    { id: 'big', type: 'logic.transform', name: 'Big path', config: { mapping: { size: 'big', amount: '{{ trigger.amount }}' } } },
    { id: 'small', type: 'logic.transform', name: 'Small path', config: { mapping: { size: 'small' } } },
    { id: 'join', type: 'logic.transform', name: 'Join', config: { mapping: { big: '{{ nodes.big.size }}', small: '{{ nodes.small.size }}' } } },
  ],
  edges: [
    { id: 'e1', source: 'start', target: 'check' },
    { id: 'e2', source: 'check', target: 'big', sourcePort: 'true' },
    { id: 'e3', source: 'check', target: 'small', sourcePort: 'false' },
    { id: 'e4', source: 'big', target: 'join' },
    { id: 'e5', source: 'small', target: 'join' },
  ],
});

describe('expressions', () => {
  const scope = { trigger: { lines: [{ w: 10 }, { w: 15.5 }], name: 'Ada' }, nodes: { x: { y: [1, 2, 3] } } };
  it('evaluates paths, functions and preserves types for whole templates', () => {
    expect(evaluateExpression("sum(trigger.lines, 'w')", scope)).toBe(25.5);
    expect(resolveTemplates('{{ nodes.x.y }}', scope)).toEqual([1, 2, 3]);
    expect(resolveTemplates('Hi {{ trigger.name }} ({{ length(nodes.x.y) }})', scope)).toBe('Hi Ada (3)');
    expect(evaluateExpression('percentDiff(110, 100)', scope)).toBeCloseTo(10);
  });
  it('blocks prototype access and unknown roots/functions', () => {
    expect(() => evaluateExpression('trigger.__proto__', scope)).toThrow();
    expect(() => evaluateExpression('process.env', scope)).toThrow(/Unknown root/);
    expect(() => evaluateExpression('eval(1)', scope)).toThrow(/Unknown function/);
  });
});

describe('workflow validation', () => {
  it('accepts a valid branching workflow', () => {
    const r = validateWorkflow(def());
    expect(r.issues.filter((i) => i.severity === 'error')).toEqual([]);
    expect(r.valid).toBe(true);
  });
  it('detects cycles, missing triggers, bad ports, unknown types and non-upstream references', () => {
    const d = def();
    d.edges.push({ id: 'e6', source: 'join', target: 'check' });
    expect(validateWorkflow(d).issues.map((i) => i.code)).toContain('CYCLE');

    const noTrigger = def();
    noTrigger.nodes = noTrigger.nodes.filter((n) => n.id !== 'start');
    noTrigger.edges = noTrigger.edges.filter((e) => e.source !== 'start');
    expect(validateWorkflow(noTrigger).issues.map((i) => i.code)).toContain('NO_TRIGGER');

    const badPort = def();
    badPort.edges[1].sourcePort = 'maybe';
    expect(validateWorkflow(badPort).issues.map((i) => i.code)).toContain('BAD_PORT');

    const unknown = def();
    unknown.nodes.push({ id: 'zz', type: 'magic.thing', name: 'Magic', config: {} });
    unknown.edges.push({ id: 'e9', source: 'join', target: 'zz' });
    expect(validateWorkflow(unknown).issues.map((i) => i.code)).toContain('UNKNOWN_NODE_TYPE');

    const badRef = def();
    badRef.nodes[2].config = { mapping: { x: '{{ nodes.small.size }}' } };
    expect(validateWorkflow(badRef).issues.map((i) => i.code)).toContain('INVALID_REFERENCE');
  });
  it('enforces tenant-disabled node types', () => {
    const d = def();
    d.nodes.push({ id: 'h', type: 'integration.http', name: 'HTTP', config: { connection: 'x', method: 'GET', path: '/' } });
    d.edges.push({ id: 'eh', source: 'join', target: 'h' });
    expect(validateWorkflow(d, { disabledNodeTypes: ['integration.http'] }).issues.map((i) => i.code)).toContain('NODE_TYPE_DISABLED');
  });
});

describe('scheduler (dead-path elimination)', () => {
  it('skips the untaken branch and runs the join once', () => {
    const plan = compileWorkflow(def());
    const states: Record<string, NodeState> = {
      start: { status: 'succeeded', port: 'out', attempt: 1 },
      check: { status: 'succeeded', port: 'true', attempt: 1 },
    };
    let step = evaluateGraph(plan, states);
    expect(step.ready).toEqual(['big']);
    expect(step.skipped).toEqual(['small']);
    states.small = { status: 'skipped', attempt: 0 };
    states.big = { status: 'succeeded', port: 'out', attempt: 1 };
    step = evaluateGraph(plan, states);
    expect(step.ready).toEqual(['join']);
    states.join = { status: 'succeeded', port: 'out', attempt: 1 };
    expect(evaluateGraph(plan, states).complete).toBe(true);
  });
  it('reports interrupted (crashed mid-node) and waiting nodes', () => {
    const plan = compileWorkflow(def());
    const step = evaluateGraph(plan, {
      start: { status: 'succeeded', port: 'out', attempt: 1 },
      check: { status: 'running', attempt: 1 },
    });
    expect(step.interrupted).toEqual(['check']);
    expect(step.complete).toBe(false);
  });
});

describe('freight rules', () => {
  it('validates ISO 6346 check digits', () => {
    expect(iso6346CheckDigit('CSQU305438')).toBe(3);
    expect(isValidContainerNumber('CSQU3054383')).toBe(true);
    expect(isValidContainerNumber('CSQU3054384')).toBe(false);
  });
  it('tolerance rule enforces both percentage and absolute limits', () => {
    const r = runValidationRules([
      { id: 'w', kind: 'tolerance', actual: 19700, expected: 18200, maxPercent: 5, maxAbsolute: 500, message: 'Weight mismatch' },
      { id: 'c', kind: 'container_numbers', value: ['CSQU3054383'], message: 'Bad container' },
    ]);
    expect(r.valid).toBe(false);
    expect(r.issues.map((i) => i.ruleId)).toEqual(['w']);
  });
});
