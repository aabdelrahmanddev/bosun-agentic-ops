import { z } from 'zod';
import {
  MCP_NAME_SEPARATOR,
  type McpToolName,
  McpToolNameSchema,
  ToolNameSchema,
  ToolTargetSchema,
} from './ids.ts';
import { JsonObjectSchema, JsonSchemaSchema } from './primitives.ts';

/**
 * Risk class of a tool. The compiler uses it to decide who may call the tool (§6.4): an agent may hold only
 * `read` and `low` tools; everything else is called by a deterministic step.
 * - `read`: no effect.
 * - `low`: a low-risk, reversible write that is idempotent by business key.
 * - `write`: a change to a system of record that is neither low-risk nor monetary.
 * - `monetary`: moves or commits money.
 * - `destructive`: cannot be undone.
 * - `external`: visible outside the company (chat, e-mail) and cannot be recalled.
 */
export const RISK_CLASSES = ['read', 'low', 'write', 'monetary', 'destructive', 'external'] as const;
export const RiskClassSchema = z.enum(RISK_CLASSES);
export type RiskClass = z.infer<typeof RiskClassSchema>;

/**
 * How the target makes a retried write safe. The platform's ledger reserves every write either way; the
 * mode decides what happens when a previous attempt may have landed (§6.3, step 4 of the ledger protocol).
 * - `native`: the target deduplicates on the key it is given, so the call is simply sent again.
 * - `lookup`: the target stores the key with the change; the tool's reconcile read finds out whether it landed.
 * - `none`: the target offers neither. An uncertain outcome becomes `UNKNOWN` and a person reconciles it.
 */
export const IDEMPOTENCY_MODES = ['native', 'lookup', 'none'] as const;
export const IdempotencyModeSchema = z.enum(IDEMPOTENCY_MODES);
export type IdempotencyMode = z.infer<typeof IdempotencyModeSchema>;

/** What the platform knows about one gateway tool. The compiler, the executor and the interceptor read it. */
export const ToolDescriptorSchema = z
  .strictObject({
    /** The gateway target (one connected system). */
    target: ToolTargetSchema,
    /** The tool's name inside the target. */
    tool: ToolNameSchema,
    /** `<target>___<tool>`: the name in `tools/list`, in policies and in specs. */
    mcpName: McpToolNameSchema,
    /** Shown to agents and to authors. */
    description: z.string().min(1),
    /** JSON Schema of the arguments. Enumerations in place of free text; money as integer minor units. */
    inputSchema: JsonSchemaSchema,
    risk: RiskClassSchema,
    idempotency: z.strictObject({
      mode: IdempotencyModeSchema,
      /**
       * The argument that carries the platform-derived idempotency key. The interceptor overwrites it on
       * every call, so a model cannot choose it. Absent only for mode `none` and for reads.
       */
      keyArgument: z.string().min(1).optional(),
    }),
    /** For mode `lookup`: the read that tells whether a write with a given key landed. */
    reconcile: z
      .strictObject({
        tool: McpToolNameSchema,
        /** The argument of the reconcile tool that takes the key. */
        keyArgument: z.string().min(1),
      })
      .optional(),
    /** The arguments that carry the amount, when the tool moves money. Durable limits sum `amountField`. */
    monetary: z
      .strictObject({
        amountField: z.string().min(1),
        currencyField: z.string().min(1),
      })
      .optional(),
    /** The tool that undoes this one. */
    compensation: McpToolNameSchema.optional(),
  })
  .superRefine((descriptor, ctx) => {
    if (descriptor.mcpName !== `${descriptor.target}${MCP_NAME_SEPARATOR}${descriptor.tool}`) {
      ctx.addIssue({ code: 'custom', path: ['mcpName'], message: 'mcpName must be "<target>___<tool>"' });
    }
    const { mode, keyArgument } = descriptor.idempotency;
    if (mode !== 'none' && keyArgument === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['idempotency', 'keyArgument'],
        message: `mode "${mode}" needs the argument that carries the key`,
      });
    }
    if (mode === 'lookup' && descriptor.reconcile === undefined) {
      ctx.addIssue({ code: 'custom', path: ['reconcile'], message: 'mode "lookup" needs a reconcile read' });
    }
    if (descriptor.risk === 'monetary' && descriptor.monetary === undefined) {
      ctx.addIssue({
        code: 'custom',
        path: ['monetary'],
        message: 'a monetary tool must name its amount field',
      });
    }
  });
export type ToolDescriptor = z.infer<typeof ToolDescriptorSchema>;

// --- The demo catalogue -----------------------------------------------------------------------------
//
// The tools of the sandbox TMS, Slack and mail targets. The argument schemas are written once, in Zod, and
// the JSON Schema of each descriptor is generated from them, so the two cannot drift.

const Reference = z.string().min(1).max(64).describe('Shipment reference, for example HF-SEA-10023');
const ContainerNo = z.string().min(1).max(32).describe('Container number (ISO 6346)');
const PlatformKey = z
  .string()
  .min(1)
  .max(200)
  .describe('Set by the platform. Any value sent by a caller is replaced.');

export const DemoToolInputs = {
  tms___getShipment: z.strictObject({ reference: Reference }),
  tms___listContainerEvents: z.strictObject({ reference: Reference, containerNo: ContainerNo }),
  tms___findChange: z.strictObject({ clientRef: z.string().min(1).max(200) }),
  tms___createException: z.strictObject({
    reference: Reference,
    kind: z.enum(['WEIGHT_DISCREPANCY', 'DOCUMENT_MISMATCH', 'OTHER']),
    summary: z.string().min(1).max(2000),
    evidence: z.array(z.string().min(1).max(500)).max(20),
    clientRef: PlatformKey,
  }),
  tms___correctWeight: z.strictObject({
    reference: Reference,
    containerNo: ContainerNo,
    declaredKg: z.int().positive(),
    correctedKg: z.int().positive(),
    clientRef: PlatformKey,
  }),
  tms___postCharge: z.strictObject({
    reference: Reference,
    containerNo: ContainerNo,
    chargeType: z.enum(['REWEIGH_FEE', 'DEMURRAGE', 'HANDLING']),
    amountMinor: z.int().positive().describe('Amount in minor units of the currency: 18000 is 180.00'),
    currency: z.enum(['EUR', 'USD']),
    idempotencyKey: PlatformKey,
  }),
  tms___voidCharge: z.strictObject({
    chargeId: z.string().min(1).max(64),
    reason: z.string().min(1).max(500),
    idempotencyKey: PlatformKey,
  }),
  tms___cancelShipment: z.strictObject({ reference: Reference, reason: z.string().min(1).max(500) }),
  slack___postMessage: z.strictObject({
    channel: z.string().min(1).max(80),
    text: z.string().min(1).max(4000),
  }),
  mail___sendEmail: z.strictObject({
    to: z.email(),
    subject: z.string().min(1).max(200),
    body: z.string().min(1).max(20_000),
  }),
} as const;

export type DemoToolName = keyof typeof DemoToolInputs;
export type DemoToolInput<Name extends DemoToolName> = z.infer<(typeof DemoToolInputs)[Name]>;

const inputSchemaOf = (name: DemoToolName) => JsonObjectSchema.parse(z.toJSONSchema(DemoToolInputs[name]));

const describeTool = (
  name: DemoToolName,
  rest: Omit<z.input<typeof ToolDescriptorSchema>, 'target' | 'tool' | 'mcpName' | 'inputSchema'>,
): ToolDescriptor => {
  const at = name.indexOf(MCP_NAME_SEPARATOR);
  return ToolDescriptorSchema.parse({
    target: name.slice(0, at),
    tool: name.slice(at + MCP_NAME_SEPARATOR.length),
    mcpName: name,
    inputSchema: inputSchemaOf(name),
    ...rest,
  });
};

const READ = { risk: 'read', idempotency: { mode: 'none' } } as const;

/** The tools every Phase A tenant slice exposes on its gateway. */
export const DEMO_TOOL_CATALOGUE: readonly ToolDescriptor[] = [
  describeTool('tms___getShipment', {
    description: 'Read a shipment with its containers, declared weights and charges.',
    ...READ,
  }),
  describeTool('tms___listContainerEvents', {
    description: 'List the recorded events of one container of a shipment, including weighings.',
    ...READ,
  }),
  describeTool('tms___findChange', {
    description:
      'Find a change by the client reference it was written with. Used to reconcile a lost response.',
    ...READ,
  }),
  describeTool('tms___createException', {
    description: 'Open an exception record on a shipment, with a summary and evidence.',
    risk: 'low',
    idempotency: { mode: 'lookup', keyArgument: 'clientRef' },
    reconcile: { tool: 'tms___findChange', keyArgument: 'clientRef' },
  }),
  describeTool('tms___correctWeight', {
    description: 'Correct the declared weight of one container of a shipment.',
    risk: 'write',
    idempotency: { mode: 'lookup', keyArgument: 'clientRef' },
    reconcile: { tool: 'tms___findChange', keyArgument: 'clientRef' },
  }),
  describeTool('tms___postCharge', {
    description: 'Post a charge to a shipment for one container.',
    risk: 'monetary',
    idempotency: { mode: 'native', keyArgument: 'idempotencyKey' },
    monetary: { amountField: 'amountMinor', currencyField: 'currency' },
    compensation: 'tms___voidCharge',
  }),
  describeTool('tms___voidCharge', {
    description: 'Void a posted charge. The compensation of tms___postCharge.',
    risk: 'write',
    idempotency: { mode: 'native', keyArgument: 'idempotencyKey' },
  }),
  describeTool('tms___cancelShipment', {
    // Listed so that the baseline policy can forbid it by name: no agent and no step may call it.
    description: 'Cancel a shipment. Cannot be undone.',
    risk: 'destructive',
    idempotency: { mode: 'none' },
  }),
  describeTool('slack___postMessage', {
    description: 'Post a message to a channel of the connected Slack workspace.',
    risk: 'external',
    idempotency: { mode: 'none' },
  }),
  describeTool('mail___sendEmail', {
    description: 'Send an e-mail from the connected mail account.',
    risk: 'external',
    idempotency: { mode: 'none' },
  }),
];

/** Finds a descriptor by its MCP name. */
export function findTool(
  catalogue: readonly ToolDescriptor[],
  name: McpToolName,
): ToolDescriptor | undefined {
  return catalogue.find((descriptor) => descriptor.mcpName === name);
}
