import { describe, expect, it } from 'vitest';
import {
  DEMO_TENANTS,
  DEMO_TOOL_CATALOGUE,
  DemoToolInputs,
  findTool,
  isPlatformError,
  LANE_SCOPES,
  laneFromScopeClaim,
  laneOAuthScope,
  McpToolNameSchema,
  mcpToolName,
  parseVersionedRef,
  RunIdSchema,
  splitMcpToolName,
  TenantIdSchema,
  ToolDescriptorSchema,
  versionedRef,
} from '../src/index.ts';

const tool = (name: string) => {
  const descriptor = findTool(DEMO_TOOL_CATALOGUE, McpToolNameSchema.parse(name));
  if (descriptor === undefined) {
    throw new Error(`No tool ${name} in the catalogue`);
  }
  return descriptor;
};

describe('the demo tool catalogue', () => {
  it('lists the ten tools by their MCP names', () => {
    expect(DEMO_TOOL_CATALOGUE.map((descriptor) => descriptor.mcpName)).toEqual([
      'tms___getShipment',
      'tms___listContainerEvents',
      'tms___findChange',
      'tms___createException',
      'tms___correctWeight',
      'tms___postCharge',
      'tms___voidCharge',
      'tms___cancelShipment',
      'slack___postMessage',
      'mail___sendEmail',
    ]);
  });

  it('gives every tool a risk class and an idempotency mode as the design fixes them', () => {
    const summary = Object.fromEntries(
      DEMO_TOOL_CATALOGUE.map((descriptor) => [
        descriptor.mcpName,
        `${descriptor.risk}/${descriptor.idempotency.mode}/${descriptor.idempotency.keyArgument ?? '-'}`,
      ]),
    );

    expect(summary).toEqual({
      tms___getShipment: 'read/none/-',
      tms___listContainerEvents: 'read/none/-',
      tms___findChange: 'read/none/-',
      tms___createException: 'low/lookup/clientRef',
      tms___correctWeight: 'write/lookup/clientRef',
      tms___postCharge: 'monetary/native/idempotencyKey',
      tms___voidCharge: 'write/native/idempotencyKey',
      tms___cancelShipment: 'destructive/none/-',
      slack___postMessage: 'external/none/-',
      mail___sendEmail: 'external/none/-',
    });
  });

  it('links the fee tool to its amount field and its compensation', () => {
    const postCharge = tool('tms___postCharge');

    expect(postCharge.monetary).toEqual({ amountField: 'amountMinor', currencyField: 'currency' });
    expect(postCharge.compensation).toBe('tms___voidCharge');
    expect(tool('tms___correctWeight').reconcile).toEqual({
      tool: 'tms___findChange',
      keyArgument: 'clientRef',
    });
  });

  it('refers only to tools that exist, and the key argument is part of each input schema', () => {
    const names = new Set<string>(DEMO_TOOL_CATALOGUE.map((descriptor) => descriptor.mcpName));

    for (const descriptor of DEMO_TOOL_CATALOGUE) {
      for (const other of [descriptor.compensation, descriptor.reconcile?.tool]) {
        expect(other === undefined || names.has(other)).toBe(true);
      }
      const properties = Object(descriptor.inputSchema.properties);
      const fields = [
        descriptor.idempotency.keyArgument,
        descriptor.monetary?.amountField,
        descriptor.monetary?.currencyField,
      ];
      for (const field of fields) {
        expect(field === undefined || field in properties).toBe(true);
      }
    }
  });

  it('publishes input schemas that close the object and type money as an integer', () => {
    const schema = tool('tms___postCharge').inputSchema;

    expect(schema.additionalProperties).toBe(false);
    expect(schema.properties).toMatchObject({
      amountMinor: { type: 'integer' },
      currency: { enum: ['EUR', 'USD'] },
      chargeType: { enum: ['REWEIGH_FEE', 'DEMURRAGE', 'HANDLING'] },
    });
  });

  it('validates tool inputs: money is a whole number of minor units', () => {
    const input = {
      reference: 'HF-SEA-10023',
      containerNo: 'MSKU1234565',
      chargeType: 'REWEIGH_FEE',
      amountMinor: 18000,
      currency: 'EUR',
      idempotencyKey: 'biz:3f2a',
    };

    expect(DemoToolInputs.tms___postCharge.safeParse(input).success).toBe(true);
    expect(DemoToolInputs.tms___postCharge.safeParse({ ...input, amountMinor: 180.5 }).success).toBe(false);
    expect(DemoToolInputs.tms___postCharge.safeParse({ ...input, currency: 'GBP' }).success).toBe(false);
    expect(DemoToolInputs.tms___postCharge.safeParse({ ...input, approved: true }).success).toBe(false);
  });
});

describe('ToolDescriptorSchema', () => {
  const descriptor = {
    target: 'tms',
    tool: 'postCharge',
    mcpName: 'tms___postCharge',
    description: 'Post a charge.',
    inputSchema: { type: 'object' },
    risk: 'monetary',
    idempotency: { mode: 'native', keyArgument: 'idempotencyKey' },
    monetary: { amountField: 'amountMinor', currencyField: 'currency' },
  };

  it('accepts a consistent descriptor', () => {
    expect(ToolDescriptorSchema.safeParse(descriptor).success).toBe(true);
  });

  it.each([
    ['an MCP name that does not match target and tool', { mcpName: 'tms___voidCharge' }, 'mcpName'],
    [
      'a write without the argument that carries the key',
      { idempotency: { mode: 'native' } },
      'idempotency.keyArgument',
    ],
    [
      'lookup mode without a reconcile read',
      { idempotency: { mode: 'lookup', keyArgument: 'clientRef' } },
      'reconcile',
    ],
    ['a monetary tool without an amount field', { monetary: undefined }, 'monetary'],
    ['an unknown risk class', { risk: 'high' }, 'risk'],
  ])('rejects %s', (_name, change, path) => {
    const result = ToolDescriptorSchema.safeParse({ ...descriptor, ...change });

    expect(result.error?.issues.map((issue) => issue.path.join('.'))).toContain(path);
  });
});

describe('identifiers', () => {
  it('joins and splits MCP tool names', () => {
    const name = mcpToolName('tms', 'postCharge');

    expect(name).toBe('tms___postCharge');
    expect(splitMcpToolName(name)).toEqual({ target: 'tms', tool: 'postCharge' });
    expect(() => mcpToolName('tms_eu', 'postCharge')).toThrow();
  });

  it('joins and splits versioned references', () => {
    expect(versionedRef('hf-ontology', 12)).toBe('hf-ontology@12');
    expect(parseVersionedRef('manifest-discrepancy@7')).toEqual({ name: 'manifest-discrepancy', version: 7 });
    expect(() => parseVersionedRef('manifest-discrepancy@0')).toThrow();
  });

  it('accepts the fixed tenants and rejects ids that could break a name or a key', () => {
    expect(DEMO_TENANTS.map((tenant) => tenant.id)).toEqual(['hanse', 'northwind', 'studio']);
    for (const bad of ['Hanse', 'hanse#prod', 'hanse/..', 'h', '-hanse', 'hanse_freight', '']) {
      expect(TenantIdSchema.safeParse(bad).success).toBe(false);
    }
  });

  it('accepts only run ids that are valid execution names', () => {
    expect(RunIdSchema.safeParse('run_01JF4ZK8Q2N7M3X5V9B6C0D1EH').success).toBe(true);
    expect(RunIdSchema.safeParse('run_01jf4zk8q2n7m3x5v9b6c0d1eh').success).toBe(false);
    expect(RunIdSchema.safeParse('01JF4ZK8Q2N7M3X5V9B6C0D1EH').success).toBe(false);
  });
});

describe('lanes', () => {
  it('uses the fixed scope strings', () => {
    expect(LANE_SCOPES).toEqual({ agent: 'lane.agent', step: 'lane.step', approved: 'lane.approved' });
    expect(laneOAuthScope('approved')).toBe('bosun-gateway/lane.approved');
  });

  it('reads the lane from a scope claim', () => {
    expect(laneFromScopeClaim('bosun-gateway/lane.step')).toBe('step');
    expect(laneFromScopeClaim('openid lane.agent')).toBe('agent');
  });

  it.each(['', 'openid', 'bosun-gateway/lane.step bosun-gateway/lane.approved', 'lane.stepper'])(
    'refuses the claim "%s": exactly one lane is required',
    (scope) => {
      let thrown: unknown;
      try {
        laneFromScopeClaim(scope);
      } catch (error) {
        thrown = error;
      }

      expect(isPlatformError(thrown, 'forbidden')).toBe(true);
    },
  );
});
