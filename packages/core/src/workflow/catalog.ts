import { z } from 'zod';

/**
 * Node type registry. Each entry defines the config schema (validated on save and publish), the output ports,
 * whether the node has external side effects (drives default retries and idempotency) and form fields for
 * the visual editor. Adding a node type means adding an entry here and a handler in the engine.
 */

export type NodeCategory = 'trigger' | 'logic' | 'ai' | 'integration' | 'human' | 'flow' | 'data';

export interface FieldSpec {
  key: string;
  label: string;
  kind:
    | 'text'
    | 'textarea'
    | 'number'
    | 'boolean'
    | 'select'
    | 'json'
    | 'expression'
    | 'agent'
    | 'workflow'
    | 'connection'
    | 'action'
    | 'role'
    | 'list';
  required?: boolean;
  options?: string[];
  help?: string;
}

export interface NodeTypeSpec {
  type: string;
  category: NodeCategory;
  label: string;
  description: string;
  ports: (config: Record<string, unknown>) => string[];
  fields: FieldSpec[];
  schema: z.ZodType;
  sideEffects: boolean;
  isTrigger?: boolean;
  defaultTimeoutMs?: number;
}

const anyValue = z.unknown();
const record = z.record(z.string(), z.unknown());
const operator = z.enum(['==', '!=', '>', '>=', '<', '<=', 'contains', 'exists', 'not_exists', 'truthy']);
const tier = z.enum(['small', 'large']);

const validationRule = z.discriminatedUnion('kind', [
  z.object({ id: z.string(), kind: z.literal('required'), value: anyValue, message: z.string(), severity: z.enum(['error', 'warning']).optional() }),
  z.object({ id: z.string(), kind: z.literal('equals'), actual: anyValue, expected: anyValue, message: z.string(), severity: z.enum(['error', 'warning']).optional() }),
  z.object({
    id: z.string(),
    kind: z.literal('tolerance'),
    actual: anyValue,
    expected: anyValue,
    maxPercent: z.number().nonnegative().optional(),
    maxAbsolute: z.number().nonnegative().optional(),
    message: z.string(),
    severity: z.enum(['error', 'warning']).optional(),
  }),
  z.object({ id: z.string(), kind: z.literal('regex'), value: anyValue, pattern: z.string(), message: z.string(), severity: z.enum(['error', 'warning']).optional() }),
  z.object({ id: z.string(), kind: z.literal('container_numbers'), value: anyValue, message: z.string(), severity: z.enum(['error', 'warning']).optional() }),
  z.object({ id: z.string(), kind: z.literal('expression'), value: anyValue, message: z.string(), severity: z.enum(['error', 'warning']).optional() }),
]);
export type ValidationRuleConfig = z.infer<typeof validationRule>;

const out = () => ['out'];

export const NODE_TYPES: NodeTypeSpec[] = [
  // ---------------------------------------------------------------- triggers
  {
    type: 'trigger.manual',
    category: 'trigger',
    label: 'Manual trigger',
    description: 'Started from the UI or API with a JSON payload.',
    ports: out,
    fields: [{ key: 'sample', label: 'Sample payload (for tests)', kind: 'json' }],
    schema: z.object({ sample: anyValue.optional(), inputSchema: record.optional() }),
    sideEffects: false,
    isTrigger: true,
  },
  {
    type: 'trigger.webhook',
    category: 'trigger',
    label: 'Webhook',
    description: 'Started by an HMAC-signed HTTP call from an external system. The tenant is derived from the endpoint, never the payload.',
    ports: out,
    fields: [{ key: 'sample', label: 'Sample payload (for tests)', kind: 'json' }],
    schema: z.object({ sample: anyValue.optional() }),
    sideEffects: false,
    isTrigger: true,
  },
  {
    type: 'trigger.email',
    category: 'trigger',
    label: 'Inbound email',
    description: 'Started when a message arrives at the workflow’s inbound address (SES in AWS).',
    ports: out,
    fields: [{ key: 'sample', label: 'Sample email (for tests)', kind: 'json' }],
    schema: z.object({ sample: anyValue.optional() }),
    sideEffects: false,
    isTrigger: true,
  },
  {
    type: 'trigger.schedule',
    category: 'trigger',
    label: 'Schedule',
    description: 'Started on a cron schedule (EventBridge Scheduler in AWS).',
    ports: out,
    fields: [{ key: 'cron', label: 'Cron expression', kind: 'text', required: true, help: 'e.g. 0 7 * * MON-FRI' }],
    schema: z.object({ cron: z.string().min(9), sample: anyValue.optional() }),
    sideEffects: false,
    isTrigger: true,
  },
  // ---------------------------------------------------------------- logic
  {
    type: 'logic.condition',
    category: 'logic',
    label: 'If / else',
    description: 'Deterministic branch. Use this, not an LLM, when the rule can be written down.',
    ports: () => ['true', 'false'],
    fields: [
      { key: 'left', label: 'Left value', kind: 'expression', required: true },
      { key: 'operator', label: 'Operator', kind: 'select', options: operator.options, required: true },
      { key: 'right', label: 'Right value', kind: 'expression' },
    ],
    schema: z.object({ left: anyValue, operator, right: anyValue.optional() }),
    sideEffects: false,
  },
  {
    type: 'logic.switch',
    category: 'logic',
    label: 'Switch',
    description: 'Route by value to one of several named ports, or "default".',
    ports: (c) => [...((c.cases as string[] | undefined) ?? []), 'default'],
    fields: [
      { key: 'value', label: 'Value', kind: 'expression', required: true },
      { key: 'cases', label: 'Cases', kind: 'list', required: true },
    ],
    schema: z.object({ value: anyValue, cases: z.array(z.string().regex(/^[a-z0-9_]+$/)).min(1) }),
    sideEffects: false,
  },
  {
    type: 'logic.transform',
    category: 'data',
    label: 'Transform',
    description: 'Build a new object from expressions.',
    ports: out,
    fields: [{ key: 'mapping', label: 'Output mapping', kind: 'json', required: true }],
    schema: z.object({ mapping: record }),
    sideEffects: false,
  },
  {
    type: 'logic.validate',
    category: 'logic',
    label: 'Business rules',
    description: 'Deterministic validation rules (required, equals, tolerance, regex, ISO 6346 container numbers).',
    ports: () => ['valid', 'invalid'],
    fields: [{ key: 'rules', label: 'Rules', kind: 'json', required: true }],
    schema: z.object({ rules: z.array(validationRule).min(1) }),
    sideEffects: false,
  },
  {
    type: 'logic.merge',
    category: 'logic',
    label: 'Merge',
    description: 'Join branches: runs once every incoming branch has finished or been skipped.',
    ports: out,
    fields: [],
    schema: z.object({}),
    sideEffects: false,
  },
  {
    type: 'logic.loop',
    category: 'flow',
    label: 'For each',
    description: 'Run a sub-workflow once per item (bounded fan-out). Loops are structured, never graph cycles.',
    ports: out,
    fields: [
      { key: 'items', label: 'Items', kind: 'expression', required: true },
      { key: 'workflowId', label: 'Sub-workflow', kind: 'workflow', required: true },
      { key: 'maxItems', label: 'Max items', kind: 'number' },
    ],
    schema: z.object({ items: anyValue, workflowId: z.string().min(1), maxItems: z.number().int().min(1).max(100).optional() }),
    sideEffects: true,
    defaultTimeoutMs: 3_600_000,
  },
  // ---------------------------------------------------------------- AI
  {
    type: 'ai.agent',
    category: 'ai',
    label: 'Agent',
    description: 'Run a published agent (pinned version) for reasoning under uncertainty. Its tool calls go through the tool gateway.',
    ports: out,
    fields: [
      { key: 'agentId', label: 'Agent', kind: 'agent', required: true },
      { key: 'input', label: 'Input', kind: 'json', required: true },
      { key: 'waitForApprovals', label: 'Wait for approvals the agent requests', kind: 'boolean' },
    ],
    schema: z.object({ agentId: z.string().min(1), input: anyValue, waitForApprovals: z.boolean().optional() }),
    sideEffects: true,
    defaultTimeoutMs: 300_000,
  },
  {
    type: 'ai.llm',
    category: 'ai',
    label: 'LLM prompt',
    description: 'Single model call (summarise, draft, reason). Optional JSON output schema.',
    ports: out,
    fields: [
      { key: 'prompt', label: 'Prompt', kind: 'textarea', required: true },
      { key: 'tier', label: 'Model tier', kind: 'select', options: tier.options },
      { key: 'outputSchema', label: 'Output JSON schema', kind: 'json' },
    ],
    schema: z.object({ prompt: z.string().min(1), tier: tier.optional(), outputSchema: record.optional() }),
    sideEffects: false,
  },
  {
    type: 'ai.extract',
    category: 'ai',
    label: 'Structured extraction',
    description: 'Extract fields from a document or text into a JSON schema; output is schema-validated.',
    ports: out,
    fields: [
      { key: 'text', label: 'Source text', kind: 'expression', required: true },
      { key: 'schema', label: 'Output JSON schema', kind: 'json', required: true },
      { key: 'instructions', label: 'Instructions', kind: 'textarea' },
      { key: 'tier', label: 'Model tier', kind: 'select', options: tier.options },
    ],
    schema: z.object({ text: anyValue, schema: record, instructions: z.string().optional(), tier: tier.optional() }),
    sideEffects: false,
  },
  {
    type: 'ai.classify',
    category: 'ai',
    label: 'Classify',
    description: 'Pick one label from a fixed list; follow with a Switch to branch.',
    ports: out,
    fields: [
      { key: 'text', label: 'Text', kind: 'expression', required: true },
      { key: 'labels', label: 'Labels', kind: 'list', required: true },
      { key: 'instructions', label: 'Instructions', kind: 'textarea' },
    ],
    schema: z.object({ text: anyValue, labels: z.array(z.string()).min(2), instructions: z.string().optional() }),
    sideEffects: false,
  },
  // ---------------------------------------------------------------- integrations
  {
    type: 'integration.action',
    category: 'integration',
    label: 'Connector action',
    description: 'Call an action on a tenant connection (TMS, CRM, helpdesk, email, Slack…) through the policy-enforcing tool gateway.',
    ports: out,
    fields: [
      { key: 'connection', label: 'Connection', kind: 'connection', required: true },
      { key: 'action', label: 'Action', kind: 'action', required: true },
      { key: 'input', label: 'Input', kind: 'json', required: true },
    ],
    schema: z.object({ connection: z.string().min(1), action: z.string().min(1), input: record.optional() }),
    sideEffects: true,
  },
  {
    type: 'integration.http',
    category: 'integration',
    label: 'HTTP request',
    description: 'Call an allow-listed host via an HTTP connection (egress is restricted per connection).',
    ports: out,
    fields: [
      { key: 'connection', label: 'Connection', kind: 'connection', required: true },
      { key: 'method', label: 'Method', kind: 'select', options: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], required: true },
      { key: 'path', label: 'Path', kind: 'text', required: true },
      { key: 'body', label: 'Body', kind: 'json' },
    ],
    schema: z.object({ connection: z.string(), method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']), path: z.string().startsWith('/'), body: anyValue.optional() }),
    sideEffects: true,
  },
  // ---------------------------------------------------------------- human
  {
    type: 'human.approval',
    category: 'human',
    label: 'Approval',
    description: 'Pause until a user with the approver role decides. The run survives restarts while it waits.',
    ports: () => ['approved', 'rejected'],
    fields: [
      { key: 'title', label: 'Title', kind: 'text', required: true },
      { key: 'summary', label: 'Summary shown to the approver', kind: 'textarea' },
      { key: 'approverRole', label: 'Approver role', kind: 'role' },
      { key: 'timeoutHours', label: 'Expires after (hours)', kind: 'number' },
      { key: 'details', label: 'Details', kind: 'json' },
    ],
    schema: z.object({
      title: z.string().min(1),
      summary: z.string().optional(),
      approverRole: z.string().optional(),
      timeoutHours: z.number().positive().max(24 * 30).optional(),
      details: anyValue.optional(),
    }),
    sideEffects: false,
    defaultTimeoutMs: 30 * 24 * 3_600_000,
  },
  // ---------------------------------------------------------------- flow control
  {
    type: 'flow.subworkflow',
    category: 'flow',
    label: 'Sub-workflow',
    description: 'Run another published workflow (pinned version) and wait for its result.',
    ports: out,
    fields: [
      { key: 'workflowId', label: 'Workflow', kind: 'workflow', required: true },
      { key: 'input', label: 'Input', kind: 'json' },
    ],
    schema: z.object({ workflowId: z.string().min(1), input: anyValue.optional() }),
    sideEffects: true,
    defaultTimeoutMs: 3_600_000,
  },
  {
    type: 'flow.wait',
    category: 'flow',
    label: 'Wait',
    description: 'Durable timer. The run is parked, not a sleeping process.',
    ports: out,
    fields: [{ key: 'durationMs', label: 'Duration (ms)', kind: 'number', required: true }],
    schema: z.object({ durationMs: z.number().int().min(0).max(30 * 24 * 3_600_000) }),
    sideEffects: false,
  },
  {
    type: 'flow.stop',
    category: 'flow',
    label: 'Stop',
    description: 'End the run with an explicit outcome.',
    ports: () => [],
    fields: [
      { key: 'outcome', label: 'Outcome', kind: 'select', options: ['succeeded', 'failed'] },
      { key: 'message', label: 'Message', kind: 'text' },
    ],
    schema: z.object({ outcome: z.enum(['succeeded', 'failed']).optional(), message: z.string().optional() }),
    sideEffects: false,
  },
  {
    type: 'doc.store',
    category: 'data',
    label: 'Store document',
    description: 'Persist a document to tenant-scoped object storage (S3 prefix per tenant) and register it.',
    ports: out,
    fields: [
      { key: 'content', label: 'Content', kind: 'expression', required: true },
      { key: 'filename', label: 'File name', kind: 'text', required: true },
      { key: 'contentType', label: 'Content type', kind: 'text' },
    ],
    schema: z.object({ content: anyValue, filename: z.string().min(1), contentType: z.string().optional() }),
    sideEffects: true,
  },
];

export const NODE_TYPE_MAP: Record<string, NodeTypeSpec> = Object.fromEntries(NODE_TYPES.map((n) => [n.type, n]));

export function portsFor(type: string, config: Record<string, unknown>, onError?: string): string[] {
  const spec = NODE_TYPE_MAP[type];
  const ports = spec ? spec.ports(config) : [];
  return onError === 'route' ? [...ports, 'error'] : ports;
}

/** Serializable catalog for the editor (schemas omitted). */
export function nodeCatalog() {
  return NODE_TYPES.map(({ type, category, label, description, fields, sideEffects, isTrigger }) => ({
    type,
    category,
    label,
    description,
    fields,
    sideEffects,
    isTrigger: Boolean(isTrigger),
    staticPorts: type === 'logic.switch' ? null : NODE_TYPE_MAP[type].ports({}),
  }));
}
