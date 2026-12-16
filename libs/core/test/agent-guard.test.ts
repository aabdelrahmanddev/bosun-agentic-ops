import type { AgentConfig, JsonSchema } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import {
  type AgentUsage,
  checkAfterToolResult,
  checkBeforeToolCall,
  checkBeforeTurn,
  filterAllowedTools,
  GATEWAY_DENIAL_TEXT,
  isPolicyDenied,
  NO_AGENT_USAGE,
  recordToolCall,
  recordTurn,
  type ToolObservation,
  validateAgentOutput,
} from '../src/index.ts';
import { compiledBundle } from './support/fixtures.ts';

function investigator(): AgentConfig {
  const config = compiledBundle().agents.find((agent) => agent.ref === 'discrepancy-investigator@1');
  if (config === undefined) throw new Error('the bundle has no investigator');
  return config;
}

describe('filterAllowedTools', () => {
  it('shows the model only the listed tools that are on the allow-list', () => {
    const listed = [
      { name: 'tms___getShipment', description: 'read' },
      { name: 'tms___postCharge', description: 'money' },
      { name: 'tms___createException', description: 'low' },
      { name: 'mail___send', description: 'external' },
    ];
    expect(filterAllowedTools(listed, investigator()).map((tool) => tool.name)).toEqual([
      'tms___getShipment',
      'tms___createException',
    ]);
  });

  it('shows nothing to an agent without tools, and never a tool the gateway does not list', () => {
    expect(filterAllowedTools([{ name: 'tms___postCharge' }], { tools: [] })).toEqual([]);
    expect(filterAllowedTools([], investigator())).toEqual([]);
  });

  it('matches names exactly', () => {
    const listed = [
      { name: 'tms___getShipments' },
      { name: 'TMS___getShipment' },
      { name: 'tms___getShipment ' },
    ];
    expect(filterAllowedTools(listed, investigator())).toEqual([]);
  });
});

describe('limits', () => {
  const limits = { maxTurns: 3, maxTokens: 1000, maxToolCalls: 2 };

  it('counts turns, tokens and tool calls without changing the usage it was given', () => {
    const afterTurn = recordTurn(NO_AGENT_USAGE, { inputTokens: 300, outputTokens: 50 });
    const afterCall = recordToolCall(afterTurn);
    expect(NO_AGENT_USAGE).toEqual({ turns: 0, tokens: 0, toolCalls: 0 });
    expect(afterTurn).toEqual({ turns: 1, tokens: 350, toolCalls: 0 });
    expect(afterCall).toEqual({ turns: 1, tokens: 350, toolCalls: 1 });
  });

  it('allows a turn below the limits and stops at the turn limit', () => {
    expect(checkBeforeTurn(limits, { turns: 2, tokens: 999, toolCalls: 0 })).toEqual({ proceed: true });
    expect(checkBeforeTurn(limits, { turns: 3, tokens: 0, toolCalls: 0 })).toEqual({
      proceed: false,
      stop: 'max_turns',
    });
  });

  it('stops at the token limit', () => {
    expect(checkBeforeTurn(limits, { turns: 1, tokens: 1000, toolCalls: 0 })).toEqual({
      proceed: false,
      stop: 'max_tokens',
    });
    expect(checkBeforeTurn(limits, { turns: 1, tokens: 5000, toolCalls: 0 })).toEqual({
      proceed: false,
      stop: 'max_tokens',
    });
  });

  it('runs a loop for exactly the allowed number of turns', () => {
    let usage: AgentUsage = NO_AGENT_USAGE;
    let turns = 0;
    while (checkBeforeTurn(limits, usage).proceed) {
      usage = recordTurn(usage, { inputTokens: 10, outputTokens: 10 });
      turns += 1;
    }
    expect(turns).toBe(3);
  });

  it('stops at the tool-call limit, and refuses a tool outside the allow-list whatever the usage', () => {
    const config = { tools: investigator().tools, limits };
    expect(checkBeforeToolCall(config, { turns: 1, tokens: 10, toolCalls: 1 }, 'tms___getShipment')).toEqual({
      proceed: true,
    });
    expect(checkBeforeToolCall(config, { turns: 1, tokens: 10, toolCalls: 2 }, 'tms___getShipment')).toEqual({
      proceed: false,
      stop: 'max_tool_calls',
    });
    for (const name of [
      'tms___postCharge',
      'tms___correctWeight',
      'no_such_tool',
      '',
      'tms___getShipment; rm',
    ]) {
      expect(checkBeforeToolCall(config, NO_AGENT_USAGE, name)).toEqual({
        proceed: false,
        stop: 'tool_not_allowed',
      });
    }
  });

  it('gives an agent with a limit of zero tool calls none', () => {
    const config = { tools: investigator().tools, limits: { ...limits, maxToolCalls: 0 } };
    expect(checkBeforeToolCall(config, NO_AGENT_USAGE, 'tms___getShipment')).toEqual({
      proceed: false,
      stop: 'max_tool_calls',
    });
  });
});

describe('a policy denial ends the loop', () => {
  const denied = (text: string): ToolObservation => ({ isError: true, text });

  it('recognises the denial of the gateway policy engine', () => {
    expect(isPolicyDenied(denied(GATEWAY_DENIAL_TEXT))).toBe(true);
    expect(isPolicyDenied(denied(`Error: ${GATEWAY_DENIAL_TEXT} by policy weight-correction-limit`))).toBe(
      true,
    );
    expect(checkAfterToolResult(denied(GATEWAY_DENIAL_TEXT))).toEqual({
      proceed: false,
      stop: 'policy_denied',
    });
  });

  it.each(['policy_denied', 'approval_required', 'approval_invalid', 'idempotency_conflict'])(
    'recognises the interceptor refusing with %s',
    (code) => {
      const text = JSON.stringify({ error: { code, message: 'refused' } });
      expect(checkAfterToolResult(denied(text))).toEqual({ proceed: false, stop: 'policy_denied' });
    },
  );

  it('lets the loop continue after a tool failure that is not a refusal', () => {
    for (const text of [
      JSON.stringify({ error: { code: 'tool_failed', message: 'shipment not found' } }),
      JSON.stringify({ error: { code: 'upstream_timeout', message: 'slow' } }),
      JSON.stringify({ error: 'policy_denied' }),
      JSON.stringify({ code: 'policy_denied' }),
      JSON.stringify(['policy_denied']),
      'shipment HF-SEA-10023 was not found',
      '{ not json',
      '',
    ]) {
      expect(checkAfterToolResult(denied(text)), text).toEqual({ proceed: true });
    }
  });

  it('does not treat a successful result as a denial because of what its text says', () => {
    // A document or a tool result can contain the words; only an error result from the gateway counts.
    const result: ToolObservation = { isError: false, text: `note: ${GATEWAY_DENIAL_TEXT}` };
    expect(checkAfterToolResult(result)).toEqual({ proceed: true });
    const body: ToolObservation = {
      isError: false,
      text: JSON.stringify({ error: { code: 'policy_denied' } }),
    };
    expect(checkAfterToolResult(body)).toEqual({ proceed: true });
  });

  it('uses the denial text observed at the gateway when one is passed', () => {
    expect(isPolicyDenied(denied('Access denied by policy'), 'Access denied by policy')).toBe(true);
    expect(isPolicyDenied(denied(GATEWAY_DENIAL_TEXT), 'Access denied by policy')).toBe(false);
  });

  it('ends a loop at the first denial: no later tool call is made', () => {
    const observations = [
      { isError: false, text: '{"shipmentRef":"HF-SEA-10023"}' },
      { isError: true, text: 'shipment events are unavailable' },
      denied(GATEWAY_DENIAL_TEXT),
      { isError: false, text: 'never reached' },
    ];
    let calls = 0;
    let stop: string | undefined;
    for (const observation of observations) {
      calls += 1;
      const decision = checkAfterToolResult(observation);
      if (!decision.proceed) {
        stop = decision.stop;
        break;
      }
    }
    expect(calls).toBe(3);
    expect(stop).toBe('policy_denied');
  });
});

describe('validateAgentOutput', () => {
  const schema: JsonSchema = investigator().outputSchema;
  const good = {
    cause: 'Re-weigh at terminal',
    evidence: ['event 4711'],
    customerNote: 'Two containers were re-weighed.',
  };

  it('accepts an output of the right shape, as a value or as JSON text', () => {
    expect(validateAgentOutput(schema, good)).toEqual({ valid: true, value: good });
    expect(validateAgentOutput(schema, JSON.stringify(good))).toEqual({ valid: true, value: good });
  });

  it('names every violation with its path, for the corrective re-ask', () => {
    const result = validateAgentOutput(schema, { cause: 7, evidence: ['a', 3], amountMinor: 18000 });
    expect(result).toEqual({
      valid: false,
      errors: [
        { path: '/customerNote', message: 'is required' },
        { path: '/cause', message: 'must be of type string, not number' },
        { path: '/evidence/1', message: 'must be of type string, not number' },
        { path: '/amountMinor', message: 'is not an allowed property' },
      ],
    });
  });

  it('refuses text that is not JSON, and values JSON cannot hold', () => {
    expect(validateAgentOutput(schema, 'Here is my answer: {')).toEqual({
      valid: false,
      errors: [{ path: '', message: 'the output is not JSON' }],
    });
    for (const output of [undefined, () => good, Number.NaN, { ...good, when: new Date(0) }, 10n]) {
      expect(validateAgentOutput(schema, output).valid).toBe(false);
    }
  });

  it('refuses an output of the wrong type altogether', () => {
    for (const output of [null, [], 'null', '"text"', 42]) {
      expect(validateAgentOutput(schema, output).valid).toBe(false);
    }
  });

  it('fails closed on a schema it cannot enforce', () => {
    const unsupported: JsonSchema = { type: 'object', patternProperties: { '^x': { type: 'string' } } };
    expect(validateAgentOutput(unsupported, {})).toEqual({
      valid: false,
      errors: [{ path: '', message: 'the schema keyword "patternProperties" is not supported' }],
    });
  });
});
