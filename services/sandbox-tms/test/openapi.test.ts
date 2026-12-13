import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import openapi from '../openapi.json' with { type: 'json' };
import { routeTable } from '../src/router.ts';
import type { ToolOperationId } from '../src/schemas.ts';
import { toolOperations } from '../src/schemas.ts';

/**
 * `openapi.json` is written by hand, because its descriptions are written for an agent, and it becomes the
 * gateway target definition. These tests keep it honest: its operations, parameters, request bodies and
 * success responses must equal what the Zod schemas in src/schemas.ts accept and produce, and it must stay
 * inside what AgentCore Gateway supports for OpenAPI targets.
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type JsonObject = { [key: string]: Json };

const isObject = (value: Json | undefined): value is JsonObject =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const DocumentSchema = z.object({
  openapi: z.string(),
  info: z.object({ title: z.string().min(1), version: z.string().min(1), description: z.string().min(1) }),
  servers: z.array(z.object({ url: z.url() })).length(1),
  security: z.array(z.record(z.string(), z.array(z.string()))),
  paths: z.record(z.string(), z.record(z.string(), z.json())),
  components: z.strictObject({ securitySchemes: z.record(z.string(), z.json()) }),
});

const OperationSchema = z.strictObject({
  operationId: z.string(),
  summary: z.string().min(1),
  description: z.string().min(1),
  parameters: z
    .array(
      z.strictObject({
        name: z.string(),
        in: z.literal('path'),
        required: z.literal(true),
        description: z.string().min(1),
        schema: z.json(),
      }),
    )
    .optional(),
  requestBody: z
    .strictObject({
      required: z.literal(true),
      content: z.strictObject({ 'application/json': z.strictObject({ schema: z.json() }) }),
    })
    .optional(),
  responses: z.record(
    z.string().regex(/^[1-5][0-9]{2}$/),
    z.strictObject({
      description: z.string().min(1),
      content: z.strictObject({ 'application/json': z.strictObject({ schema: z.json() }) }),
    }),
  ),
});

const document = DocumentSchema.parse(openapi);

const operations = Object.entries(document.paths).flatMap(([path, methods]) =>
  Object.entries(methods).map(([method, operation]) => ({
    path,
    method: method.toUpperCase(),
    operation: OperationSchema.parse(operation),
  })),
);

function documented(operationId: ToolOperationId) {
  const found = operations.find((entry) => entry.operation.operationId === operationId);
  if (found === undefined) throw new Error(`openapi.json has no operation ${operationId}`);
  return found;
}

/** The schema keywords of an OpenAPI 3.0 Schema Object that this document may use. */
const SCHEMA_KEYWORDS = new Set([
  'type',
  'description',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'enum',
  'pattern',
  'minLength',
  'maxLength',
  'minimum',
  'maximum',
  'minItems',
  'maxItems',
  'nullable',
]);
const SCHEMA_TYPES = ['string', 'integer', 'number', 'boolean', 'array', 'object'];

/** Structural problems of one schema and everything nested in it. */
function schemaProblems(schema: Json, at: string): string[] {
  if (!isObject(schema)) return [`${at}: is not an object`];
  const problems: string[] = [];
  for (const keyword of Object.keys(schema)) {
    if (!SCHEMA_KEYWORDS.has(keyword)) problems.push(`${at}: keyword ${keyword} is not allowed`);
  }
  if (typeof schema.type !== 'string' || !SCHEMA_TYPES.includes(schema.type)) {
    problems.push(`${at}: type must be one of ${SCHEMA_TYPES.join(', ')}`);
  }
  if (schema.type === 'array') {
    if (schema.items === undefined) problems.push(`${at}: an array needs items`);
    else problems.push(...schemaProblems(schema.items, `${at}[]`));
  }
  const properties = isObject(schema.properties) ? schema.properties : {};
  for (const [name, property] of Object.entries(properties)) {
    problems.push(...schemaProblems(property, `${at}.${name}`));
    if (!isObject(property) || typeof property.description !== 'string' || property.description.length < 3) {
      problems.push(`${at}.${name}: needs a description`);
    }
  }
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) {
      if (typeof name !== 'string' || !Object.hasOwn(properties, name)) {
        problems.push(`${at}: required names ${String(name)}, which is not a property`);
      }
    }
  }
  return problems;
}

/**
 * A schema without the parts that carry no contract: descriptions are dropped, and the two spellings of
 * "any value" for additionalProperties (`true` and `{}`) are made one.
 */
function contractOf(schema: Json): Json {
  if (Array.isArray(schema)) return schema.map(contractOf);
  if (!isObject(schema)) return schema;
  const result: JsonObject = {};
  for (const [keyword, value] of Object.entries(schema)) {
    if (keyword === 'description') continue;
    if (keyword === 'properties' && isObject(value)) {
      result.properties = Object.fromEntries(
        Object.entries(value).map(([name, property]) => [name, contractOf(property)]),
      );
    } else if (keyword === 'additionalProperties' && isObject(value) && Object.keys(value).length === 0) {
      result.additionalProperties = true;
    } else if (keyword === 'required' && Array.isArray(value)) {
      result.required = [...value].sort();
    } else {
      result[keyword] = contractOf(value);
    }
  }
  return result;
}

const fromZod = (schema: z.ZodType): Json =>
  contractOf(z.json().parse(z.toJSONSchema(schema, { target: 'openapi-3.0' })));

const toolIds = Object.keys(toolOperations).filter((id): id is ToolOperationId =>
  Object.hasOwn(toolOperations, id),
);

describe('openapi.json is a valid, gateway-compatible document', () => {
  it('is OpenAPI 3.0 with one server URL', () => {
    expect(document.openapi).toMatch(/^3\.0\.\d+$/);
  });

  it('uses none of the features AgentCore Gateway does not support', () => {
    const text = JSON.stringify(openapi);
    for (const unsupported of ['"oneOf"', '"anyOf"', '"allOf"', '"$ref"', '"callbacks"', '"links"']) {
      expect(text, unsupported).not.toContain(unsupported);
    }
    for (const { operation } of operations) {
      // Path parameters only, in the plain form: no query, header or cookie parameters and no serialisation style.
      expect(operation.parameters?.every((parameter) => parameter.in === 'path') ?? true).toBe(true);
    }
  });

  it('has structurally valid schemas, with a description on every property', () => {
    const problems = operations.flatMap(({ operation }) => [
      ...(operation.parameters ?? []).flatMap((parameter) =>
        schemaProblems(parameter.schema, `${operation.operationId} parameter ${parameter.name}`),
      ),
      ...(operation.requestBody === undefined
        ? []
        : schemaProblems(
            operation.requestBody.content['application/json'].schema,
            `${operation.operationId} body`,
          )),
      ...Object.entries(operation.responses).flatMap(([status, response]) =>
        schemaProblems(response.content['application/json'].schema, `${operation.operationId} ${status}`),
      ),
    ]);
    expect(problems).toEqual([]);
  });

  it('declares every path parameter that its path template names, and no other', () => {
    for (const { path, operation } of operations) {
      const inTemplate = [...path.matchAll(/\{(\w+)\}/g)].map((match) => match[1]);
      expect((operation.parameters ?? []).map((parameter) => parameter.name)).toEqual(inTemplate);
    }
  });

  it('has unique operation ids and tells the agent what each tool does and when to use it', () => {
    const ids = operations.map(({ operation }) => operation.operationId);
    expect(new Set(ids).size).toBe(ids.length);
    for (const { operation } of operations) {
      expect(operation.description.length, operation.operationId).toBeGreaterThan(120);
      expect(operation.description, operation.operationId).toMatch(
        /\bUse it\b|\bidempotent\b|\bdo not repeat\b/,
      );
    }
  });

  it('declares an OAuth2 client-credentials scheme, in the two places a deployment can strip in one step', () => {
    const scheme = z
      .object({
        type: z.literal('oauth2'),
        flows: z.strictObject({
          clientCredentials: z.strictObject({ tokenUrl: z.url(), scopes: z.record(z.string(), z.string()) }),
        }),
      })
      .parse(document.components.securitySchemes.tmsOAuth);
    expect(Object.keys(scheme.flows.clientCredentials.scopes)).toContain('tms/access');
    expect(document.security).toEqual([{ tmsOAuth: ['tms/access'] }]);
    // OperationSchema is strict and has no `security` key, so no operation overrides the document-level one.
  });
});

describe('openapi.json and the Zod schemas describe the same tool surface', () => {
  it('lists exactly the eight tool operations, with the method and path the router serves', () => {
    expect(operations.map(({ operation }) => operation.operationId).sort()).toEqual([...toolIds].sort());
    expect(toolIds).toHaveLength(8);

    const served = routeTable();
    for (const id of toolIds) {
      const { path, method } = documented(id);
      expect({ id, path, method }).toEqual({
        id,
        path: toolOperations[id].path,
        method: toolOperations[id].method,
      });
      expect(served).toContainEqual({ operationId: id, method, path, scope: 'tms/access' });
    }
  });

  it('exposes no admin endpoint', () => {
    expect(Object.keys(document.paths).filter((path) => path.startsWith('/admin'))).toEqual([]);
    const adminRoutes = routeTable().filter((route) => route.scope === 'tms/admin');
    expect(adminRoutes.length).toBeGreaterThan(0);
    for (const route of adminRoutes) {
      expect(route.path.startsWith('/admin/')).toBe(true);
      expect(operations.map(({ operation }) => operation.operationId)).not.toContain(route.operationId);
    }
  });

  it.each(toolIds)('%s: path parameters match', (id) => {
    const { operation } = documented(id);
    const expected = z
      .object({ properties: z.record(z.string(), z.json()).default({}) })
      .parse(fromZod(toolOperations[id].params)).properties;
    const actual = Object.fromEntries(
      (operation.parameters ?? []).map((parameter) => [parameter.name, contractOf(parameter.schema)]),
    );
    expect(actual).toEqual(expected);
  });

  it.each(toolIds)(
    '%s: request body matches (same fields, required set, enums, patterns and bounds)',
    (id) => {
      const { operation } = documented(id);
      const body = toolOperations[id].body;
      if (body === null) {
        expect(operation.requestBody).toBeUndefined();
      } else {
        expect(operation.requestBody).toBeDefined();
        const schema = operation.requestBody?.content['application/json'].schema;
        expect(schema === undefined ? undefined : contractOf(schema)).toEqual(fromZod(body));
      }
    },
  );

  it.each(toolIds)('%s: success response matches', (id) => {
    const { operation } = documented(id);
    const expected = fromZod(toolOperations[id].response);
    const successes = Object.entries(operation.responses).filter(([status]) => status.startsWith('2'));
    expect(successes.map(([status]) => status)).toContain(String(toolOperations[id].successStatus));
    for (const [, response] of successes) {
      expect(contractOf(response.content['application/json'].schema)).toEqual(expected);
    }
  });

  it('would notice a drifted enum or a dropped required field', () => {
    const { operation } = documented('postCharge');
    const schema = operation.requestBody?.content['application/json'].schema;
    if (schema === undefined || !isObject(schema) || !Array.isArray(schema.required)) {
      throw new Error('postCharge has no request body schema');
    }
    const expected = fromZod(toolOperations.postCharge.body);
    const withoutKey = { ...schema, required: schema.required.filter((name) => name !== 'idempotencyKey') };
    expect(contractOf(withoutKey)).not.toEqual(expected);
    const properties = isObject(schema.properties) ? schema.properties : {};
    const otherCurrency = {
      ...schema,
      properties: { ...properties, currency: { type: 'string', enum: ['EUR', 'USD', 'GBP'] } },
    };
    expect(contractOf(otherCurrency)).not.toEqual(expected);
  });
});
