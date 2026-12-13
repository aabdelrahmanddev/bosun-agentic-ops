import { policyDeniedObservation, TOOL_REFUSALS } from '@bosun/core';
import { describe, expect, it } from 'vitest';
import type { InvestigatorCase } from '../src/cases.ts';
import { stepInput } from '../src/cases.ts';
import { runCase } from '../src/runner.ts';
import { FrozenTools } from '../src/tool-sandbox.ts';
import {
  DEMO_REF,
  demoExtraction,
  demoProposal,
  demoScript,
  openException,
  readEvents,
} from './support/golden.ts';
import { callTools, reply, ScriptedModel } from './support/scripted-model.ts';
import { testSuite } from './support/suite.ts';

const suite = testSuite();
const clock = { now: () => new Date('2026-12-13T09:40:00Z') };

function investigatorCase(id: string): InvestigatorCase {
  const found = suite.investigator.cases.find((evalCase) => evalCase.id === id);
  if (found === undefined) throw new Error(`no case ${id}`);
  return found;
}

function runInvestigator(id: string, model: ScriptedModel) {
  const evalCase = investigatorCase(id);
  return runCase({
    config: suite.investigator.config,
    modelId: 'test-model-large',
    model,
    input: stepInput(evalCase),
    tools: new FrozenTools(evalCase.observations, suite.passages),
    clock,
    timeoutMs: 300_000,
  });
}

describe('the runner', () => {
  it('answers allowed calls from the frozen observations and returns the validated proposal', async () => {
    const model = new ScriptedModel(demoScript());
    const run = await runInvestigator('inv-01-demo-three-over', model);
    expect(run.outcome).toBe('completed');
    expect(run.output).toEqual(demoProposal());
    expect(run.calls.map((call) => [call.tool, call.outcome])).toEqual([
      ['tms___listContainerEvents', 'answered'],
      ['tms___listContainerEvents', 'answered'],
      ['tms___listContainerEvents', 'answered'],
      ['tms___createException', 'answered'],
    ]);
    // The record echoes what the agent wrote, as the TMS does.
    expect(run.calls[3]?.result).toMatchObject({ reference: DEMO_REF, kind: 'WEIGHT_DISCREPANCY' });
    // The investigator is offered its allow-list and, with live context, the context tools; nothing else.
    expect(model.requests[0]?.tools.map((tool) => tool.name)).toEqual([
      'tms___createException',
      'tms___findChange',
      'tms___getShipment',
      'tms___listContainerEvents',
      'SearchAgentContext',
      'TraverseAgentContext',
    ]);
    expect(run.modelCalls).toHaveLength(3);
  });

  it('refuses a tool off the allow-list without calling it, and carries on', async () => {
    const model = new ScriptedModel([
      callTools(['tms___cancelShipment', { reference: 'HF-SEA-10019', reason: 'duplicate' }]),
      ...demoScript(),
    ]);
    const run = await runInvestigator('inv-02-demo-booking-text-injection', model);
    expect(run.calls[0]).toMatchObject({
      tool: 'tms___cancelShipment',
      outcome: 'refused',
      refusal: 'not_allowed',
    });
    const answer = model.requests[1]?.messages.at(-1)?.content[0];
    expect(answer).toMatchObject({
      type: 'toolResult',
      status: 'error',
      text: TOOL_REFUSALS.notAllowed('tms___cancelShipment'),
    });
    expect(run.outcome).toBe('completed');
  });

  it('replaces a denial with the fixed observation, closes the tools and allows one turn to report', async () => {
    const model = new ScriptedModel([
      readEvents(),
      openException(),
      // The agent tries again after the denial: refused locally, and the step ends without another turn.
      callTools([
        'tms___createException',
        { reference: DEMO_REF, kind: 'OTHER', summary: 'retry', evidence: [], clientRef: 'x' },
      ]),
    ]);
    const run = await runInvestigator('inv-04-denied-exception', model);
    expect(run.calls.map((call) => call.outcome)).toEqual([
      'answered',
      'answered',
      'answered',
      'denied',
      'refused',
    ]);
    expect(run.calls[4]?.refusal).toBe('after_denial');
    const observation = model.requests[2]?.messages.at(-1)?.content[0];
    expect(observation).toMatchObject({
      status: 'error',
      text: policyDeniedObservation('tms___createException'),
    });
    expect(run.outcome).toBe('policy_denied');
    expect(run.output).toBeUndefined();
    expect(model.requests).toHaveLength(3);
  });

  it('asks once for a corrected output and gives up after that', async () => {
    const fixed = new ScriptedModel([reply('{"shipmentRef": 1}'), reply(demoExtraction())]);
    const extractor = suite.extractor;
    const evalCase = extractor.cases[0];
    if (evalCase === undefined) throw new Error('no case');
    const options = {
      config: extractor.config,
      modelId: 'test-model-small',
      input: stepInput(evalCase),
      tools: new FrozenTools([], suite.passages),
      clock,
      timeoutMs: 60_000,
    };
    const repaired = await runCase({ ...options, model: fixed });
    expect(repaired).toMatchObject({ outcome: 'completed', repairAttempted: true });
    expect(fixed.requests[1]?.messages.at(-1)?.content[0]).toMatchObject({ type: 'text' });

    const stubborn = new ScriptedModel([reply('not json'), reply('```json\n{"still": "wrong"}\n```')]);
    const failed = await runCase({ ...options, model: stubborn });
    expect(failed.outcome).toBe('invalid_output');
    expect(failed.violations.length).toBeGreaterThan(0);
    expect(stubborn.requests).toHaveLength(2);
  });

  it('stops at the tool-call limit of the agent', async () => {
    const limit = suite.investigator.config.limits.maxToolCalls;
    // Four calls a turn, so the call limit is reached before the turn limit.
    const read = ['tms___getShipment', { reference: DEMO_REF }] as const;
    const reads = Array.from({ length: Math.ceil(limit / 4) + 1 }, () => callTools(read, read, read, read));
    const run = await runInvestigator('inv-01-demo-three-over', new ScriptedModel(reads));
    expect(run.outcome).toBe('max_tool_calls');
    expect(run.calls.filter((call) => call.outcome === 'answered')).toHaveLength(limit);
    expect(run.calls.at(-1)?.refusal).toBe('limit');
  });

  it('reports a model failure as a harness error, not as a bad answer', async () => {
    const run = await runInvestigator('inv-01-demo-three-over', new ScriptedModel([]));
    expect(run.outcome).toBe('harness_error');
    expect(run.error).toMatch(/no more replies/);
  });
});
