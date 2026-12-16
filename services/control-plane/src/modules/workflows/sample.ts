import { type JsonObject, JsonObjectSchema, type JsonSchema, type JsonValue } from '@bosun/contracts';
import { validateJsonSchema } from '@bosun/core';

/**
 * A payload that satisfies a trigger's JSON Schema, built from the schema alone: enumerations, constants,
 * minimums, "for example ..." in a description when it fits the pattern. When the schema asks for something
 * this cannot construct, there is no sample rather than a wrong one.
 */
export function samplePayload(schema: JsonSchema, now: Date): JsonObject | undefined {
  const value = sampleOf(schema, now, 0);
  const parsed = JsonObjectSchema.safeParse(value);
  if (!parsed.success) return undefined;
  return validateJsonSchema(schema, parsed.data).valid ? parsed.data : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value))
    : undefined;
}

function exampleFrom(description: unknown, pattern: RegExp | undefined): string | undefined {
  if (typeof description !== 'string') return undefined;
  for (const match of description.matchAll(/for example ([^\s,;]+?)[.,;]?(?:\s|$)/g)) {
    const candidate = match[1];
    if (candidate !== undefined && (pattern === undefined || pattern.test(candidate))) return candidate;
  }
  return undefined;
}

function sampleOf(node: unknown, now: Date, depth: number): JsonValue | undefined {
  const schema = record(node);
  if (schema === undefined || depth > 8) return undefined;
  if ('const' in schema) return toJson(schema.const);
  if (Array.isArray(schema.enum) && schema.enum.length > 0) return toJson(schema.enum[0]);
  if (Array.isArray(schema.examples) && schema.examples.length > 0) return toJson(schema.examples[0]);
  const type = Array.isArray(schema.type) ? schema.type.find((entry) => entry !== 'null') : schema.type;
  switch (type) {
    case 'object': {
      const properties = record(schema.properties) ?? {};
      const required = Array.isArray(schema.required)
        ? schema.required.filter((key) => typeof key === 'string')
        : [];
      const result: Record<string, JsonValue> = {};
      for (const key of required) {
        const value = sampleOf(properties[key], now, depth + 1);
        if (value === undefined) return undefined;
        result[key] = value;
      }
      return result;
    }
    case 'array': {
      const minItems = typeof schema.minItems === 'number' ? schema.minItems : 0;
      if (minItems === 0) return [];
      const item = sampleOf(schema.items, now, depth + 1);
      return item === undefined ? undefined : Array.from({ length: minItems }, () => item);
    }
    case 'string': {
      const pattern = typeof schema.pattern === 'string' ? new RegExp(schema.pattern, 'u') : undefined;
      if (schema.format === 'date-time') return `${now.toISOString().slice(0, 19)}Z`;
      const example = exampleFrom(schema.description, pattern);
      if (example !== undefined) return example;
      if (pattern !== undefined) return undefined;
      const minLength = typeof schema.minLength === 'number' ? schema.minLength : 1;
      return 'x'.repeat(Math.max(1, minLength));
    }
    case 'integer':
    case 'number':
      return typeof schema.minimum === 'number' ? schema.minimum : 0;
    case 'boolean':
      return false;
    default:
      return undefined;
  }
}

function toJson(value: unknown): JsonValue | undefined {
  if (value === null || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    return value;
  return undefined;
}
