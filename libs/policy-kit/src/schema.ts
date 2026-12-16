import { z } from 'zod';
import { PolicyKitError } from './errors.ts';

/**
 * The Cedar schema of one gateway, built from its tool list.
 *
 * `mcpToCedarSchema` from the Dogwood package was tried first and does not fit: it emits the package's own
 * `Drupe` namespace with `User` and `Gateway` entities and turns string enumerations into enum entity types.
 * Policy in AgentCore uses the `AgentCore` namespace, the principal `AgentCore::OAuthUser` whose JWT claims
 * are tags, and compares arguments as plain values (`context.input.currency == "EUR"`). So the schema is
 * built explicitly here, from the same `tools/list` shape.
 */

export const NAMESPACE = 'AgentCore';
export const PRINCIPAL_TYPE = `${NAMESPACE}::OAuthUser`;
export const RESOURCE_TYPE = `${NAMESPACE}::Gateway`;
export const ACTION_TYPE = `${NAMESPACE}::Action`;

/** The subset of JSON Schema that tool arguments may use. `number` is absent on purpose: see `describeIssue`. */
interface JsonSchemaNode {
  type: 'string' | 'integer' | 'boolean' | 'array' | 'object';
  enum?: string[] | undefined;
  items?: JsonSchemaNode | undefined;
  properties?: Record<string, JsonSchemaNode> | undefined;
  required?: string[] | undefined;
}

const JsonSchemaNodeSchema: z.ZodType<JsonSchemaNode> = z.lazy(() =>
  z.discriminatedUnion('type', [
    z.object({ type: z.literal('string'), enum: z.array(z.string()).min(1).optional() }),
    z.object({ type: z.literal('integer') }),
    z.object({ type: z.literal('boolean') }),
    z.object({ type: z.literal('array'), items: JsonSchemaNodeSchema }),
    z.object({
      type: z.literal('object'),
      properties: z.record(z.string(), JsonSchemaNodeSchema).optional(),
      required: z.array(z.string()).optional(),
    }),
  ]),
);

/** `<target>___<tool>`, the name a tool has in `tools/list` and in policies. */
const TOOL_NAME = /^[A-Za-z][A-Za-z0-9_-]*___[A-Za-z][A-Za-z0-9_-]*$/;
/** Policies read arguments as `context.input.<field>`, so a field name must be a Cedar identifier. */
const FIELD_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** One entry of an MCP `tools/list` result, as far as policies need it. Other keys are ignored. */
export const ToolDescriptorSchema = z.object({
  name: z.string().regex(TOOL_NAME, 'must be "<target>___<tool>"'),
  description: z.string().optional(),
  inputSchema: z.object({
    type: z.literal('object'),
    properties: z.record(z.string(), JsonSchemaNodeSchema).optional(),
    required: z.array(z.string()).optional(),
  }),
});
export type ToolDescriptor = z.input<typeof ToolDescriptorSchema>;

export type FieldType =
  | { readonly kind: 'string'; readonly enum?: readonly string[] }
  | { readonly kind: 'long' }
  | { readonly kind: 'boolean' }
  | { readonly kind: 'set'; readonly element: FieldType }
  | { readonly kind: 'record'; readonly fields: readonly FieldSpec[] };

export interface FieldSpec {
  readonly name: string;
  readonly type: FieldType;
  readonly required: boolean;
}

export interface ToolSpec {
  readonly name: string;
  readonly fields: readonly FieldSpec[];
}

export interface GatewaySchema {
  /** Cedar schema text in the form Policy in AgentCore uses: claims of the principal are tags. */
  readonly text: string;
  /** The tools with their typed arguments, in the order given. The probe grid is generated from them. */
  readonly tools: readonly ToolSpec[];
}

function toFieldType(node: JsonSchemaNode, path: string): FieldType {
  switch (node.type) {
    case 'string':
      return node.enum === undefined ? { kind: 'string' } : { kind: 'string', enum: node.enum };
    case 'integer':
      return { kind: 'long' };
    case 'boolean':
      return { kind: 'boolean' };
    case 'array': {
      if (node.items === undefined)
        throw new PolicyKitError('tool_schema', `${path}: an array needs "items"`);
      return { kind: 'set', element: toFieldType(node.items, `${path}[]`) };
    }
    case 'object':
      return { kind: 'record', fields: toFields(node.properties, node.required, path) };
  }
}

function toFields(
  properties: Record<string, JsonSchemaNode> | undefined,
  required: readonly string[] | undefined,
  path: string,
): FieldSpec[] {
  const names = Object.keys(properties ?? {});
  for (const name of required ?? []) {
    if (!names.includes(name)) {
      throw new PolicyKitError('tool_schema', `${path}: required field "${name}" is not in "properties"`);
    }
  }
  return Object.entries(properties ?? {}).map(([name, node]) => {
    if (!FIELD_NAME.test(name)) {
      throw new PolicyKitError('tool_schema', `${path}: field name "${name}" is not a Cedar identifier`);
    }
    return {
      name,
      type: toFieldType(node, `${path}.${name}`),
      required: (required ?? []).includes(name),
    };
  });
}

function describeIssue(issue: z.core.$ZodIssue): string {
  const where = issue.path.join('.');
  // The one refusal that needs explaining: a fractional type would let a float carry money (CONTRIBUTING
  // rule 9), and the policy engine rounds decimals to four places (§6.5).
  const hint = issue.path.at(-1) === 'type' ? ' (supported: string, integer, boolean, array, object)' : '';
  return `${where}: ${issue.message}${hint}`;
}

function renderType(type: FieldType, indent: string): string {
  switch (type.kind) {
    case 'string':
      return 'String';
    case 'long':
      return 'Long';
    case 'boolean':
      return 'Bool';
    case 'set':
      return `Set<${renderType(type.element, indent)}>`;
    case 'record':
      return renderRecord(type.fields, indent);
  }
}

function renderRecord(fields: readonly FieldSpec[], indent: string): string {
  if (fields.length === 0) return '{}';
  const inner = `${indent}  `;
  const lines = fields.map(
    (field) => `${inner}"${field.name}"${field.required ? '' : '?'}: ${renderType(field.type, inner)}`,
  );
  return `{\n${lines.join(',\n')}\n${indent}}`;
}

/**
 * Renders the schema text. `principalDeclaration` is the one line that differs between the form the policy
 * engine uses (claims are tags) and the form the local Dogwood evaluator can be fed (see `dialect.ts`).
 */
export function renderSchemaText(tools: readonly ToolSpec[], principalDeclaration: string): string {
  const actions = tools.map(
    (tool) =>
      `  action "${tool.name}" appliesTo {\n` +
      '    principal: [OAuthUser],\n' +
      '    resource: [Gateway],\n' +
      `    context: { "input": ${renderRecord(tool.fields, '    ')} }\n` +
      '  };',
  );
  return `namespace ${NAMESPACE} {\n  ${principalDeclaration}\n  entity Gateway;\n${actions.join('\n')}\n}\n`;
}

/**
 * Builds the gateway schema every policy is validated against. Input is the gateway's `tools/list` result;
 * it is parsed here because it comes from outside the process.
 */
export function buildSchema(tools: readonly unknown[]): GatewaySchema {
  const specs: ToolSpec[] = [];
  const seen = new Set<string>();
  tools.forEach((tool, index) => {
    const parsed = ToolDescriptorSchema.safeParse(tool);
    if (!parsed.success) {
      const issues = parsed.error.issues.map(describeIssue).join('; ');
      throw new PolicyKitError('tool_schema', `tool #${index}: ${issues}`);
    }
    const { name, inputSchema } = parsed.data;
    if (seen.has(name)) throw new PolicyKitError('tool_schema', `tool "${name}" is listed twice`);
    seen.add(name);
    specs.push({ name, fields: toFields(inputSchema.properties, inputSchema.required, name) });
  });
  if (specs.length === 0) throw new PolicyKitError('tool_schema', 'a gateway schema needs at least one tool');
  return { text: renderSchemaText(specs, 'entity OAuthUser tags String;'), tools: specs };
}
