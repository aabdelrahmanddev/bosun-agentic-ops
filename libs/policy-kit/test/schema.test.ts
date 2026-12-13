import { beforeAll, describe, expect, it } from 'vitest';
import { buildSchema, init, PolicyKitError, validatePolicySet } from '../src/index.ts';
import { doc, GATEWAY, TOOLS } from './fixtures.ts';

beforeAll(init);

function messageOf(run: () => unknown): string {
  try {
    run();
  } catch (thrown) {
    if (thrown instanceof PolicyKitError && thrown.code === 'tool_schema') return thrown.message;
    return `unexpected: ${String(thrown)}`;
  }
  return 'did not throw';
}

const tool = (properties: Record<string, unknown>, required: string[] = []) => ({
  name: 'crm___update',
  inputSchema: { type: 'object', properties, required },
});

describe('buildSchema', () => {
  it('renders the AgentCore entity model: a tagged OAuth principal, a gateway, one action per tool', () => {
    const { text, tools } = buildSchema(TOOLS);
    expect(text).toContain('namespace AgentCore {');
    expect(text).toContain('entity OAuthUser tags String;');
    expect(text).toContain('entity Gateway;');
    expect(text).toContain('action "ledger___pay" appliesTo {');
    expect(text).toContain('"amountMinor": Long');
    expect(text).toContain('"currency": String');
    expect(text).toContain('"memo"?: String');
    expect(tools.map((spec) => spec.name)).toEqual(['ledger___read', 'ledger___pay']);
  });

  it('produces a schema both evaluators accept, against which a policy on the arguments validates', () => {
    const schema = buildSchema([
      tool(
        {
          id: { type: 'string' },
          flags: { type: 'array', items: { type: 'string' } },
          active: { type: 'boolean' },
          address: {
            type: 'object',
            properties: { city: { type: 'string' }, floor: { type: 'integer' } },
            required: ['city'],
          },
        },
        ['id', 'address'],
      ),
      { name: 'crm___ping', inputSchema: { type: 'object' } },
    ]);
    const policy = doc(
      'uses_nested_arguments',
      `permit (principal, action == AgentCore::Action::"crm___update", resource == AgentCore::Gateway::"${GATEWAY}")
       when { context.input.address.city == "Hamburg" && context.input has flags && context.input.flags.contains("vip") };`,
    );
    expect(validatePolicySet([policy], schema)).toEqual([]);
  });

  it('refuses a fractional number type and says which types exist', () => {
    const message = messageOf(() => buildSchema([tool({ amount: { type: 'number' } })]));
    expect(message).toContain('inputSchema.properties.amount.type');
    expect(message).toContain('supported: string, integer, boolean, array, object');
  });

  it('refuses tool lists it cannot represent', () => {
    expect(messageOf(() => buildSchema([]))).toContain('at least one tool');
    expect(messageOf(() => buildSchema([TOOLS[0], TOOLS[0]]))).toContain('listed twice');
    expect(
      messageOf(() => buildSchema([{ name: 'no-separator', inputSchema: { type: 'object' } }])),
    ).toContain('<target>___<tool>');
    expect(messageOf(() => buildSchema([tool({ 'not-an-identifier': { type: 'string' } })]))).toContain(
      'not a Cedar identifier',
    );
    expect(messageOf(() => buildSchema([tool({ id: { type: 'string' } }, ['missing'])]))).toContain(
      'required field "missing"',
    );
    expect(messageOf(() => buildSchema(['not a tool']))).toContain('tool #0');
  });
});
