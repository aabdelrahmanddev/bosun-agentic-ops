import type { JsonSchema, JsonValue } from '@bosun/contracts';
import { DEMO_TOOL_CATALOGUE } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { checkSchemaSupported, validateJsonSchema } from '../src/index.ts';
import { compiledBundle } from './support/fixtures.ts';

const valid = (schema: JsonSchema, value: JsonValue): boolean => validateJsonSchema(schema, value).valid;
const messages = (schema: JsonSchema, value: JsonValue): string[] => {
  const result = validateJsonSchema(schema, value);
  return result.valid ? [] : result.errors.map((error) => `${error.path}: ${error.message}`);
};

describe('validateJsonSchema', () => {
  const typeCases: [string, JsonValue, JsonValue][] = [
    ['null', null, 'x'],
    ['boolean', false, 0],
    ['object', {}, []],
    ['array', [], {}],
    ['number', 1.5, '1.5'],
    ['integer', 3, 3.5],
    ['string', '', null],
  ];
  it.each(typeCases)('checks the type %s', (type, good, bad) => {
    expect(valid({ type }, good)).toBe(true);
    expect(valid({ type }, bad)).toBe(false);
  });

  it('treats a whole number written with a fraction as an integer, and accepts a list of types', () => {
    expect(valid({ type: 'integer' }, 3.0)).toBe(true);
    expect(valid({ type: ['string', 'null'] }, null)).toBe(true);
    expect(valid({ type: ['string', 'null'] }, 'x')).toBe(true);
    expect(messages({ type: ['string', 'null'] }, 1)).toEqual([
      ': must be of type string or null, not number',
    ]);
    expect(messages({ type: 'array' }, null)).toEqual([': must be of type array, not null']);
  });

  it('checks enum and const structurally', () => {
    expect(valid({ enum: ['a', 1, null, { k: [1, 2] }] }, { k: [1, 2] })).toBe(true);
    expect(valid({ enum: ['a', 1, null] }, 'b')).toBe(false);
    expect(valid({ const: { a: 1, b: 2 } }, { b: 2, a: 1 })).toBe(true);
    expect(valid({ const: { a: 1 } }, { a: 1, b: 2 })).toBe(false);
    expect(valid({ const: [1, 2] }, [2, 1])).toBe(false);
    expect(valid({ const: 1 }, '1')).toBe(false);
  });

  it('checks strings: length in code points, and patterns', () => {
    expect(valid({ type: 'string', minLength: 2, maxLength: 3 }, 'ab')).toBe(true);
    expect(valid({ type: 'string', minLength: 2 }, 'a')).toBe(false);
    expect(valid({ type: 'string', maxLength: 3 }, 'abcd')).toBe(false);
    expect(valid({ type: 'string', maxLength: 1 }, '\u{1F6A2}')).toBe(true);
    expect(valid({ type: 'string', pattern: '^[A-Z]{4}[0-9]{7}$' }, 'MSKU1234565')).toBe(true);
    expect(messages({ type: 'string', pattern: '^[A-Z]{4}[0-9]{7}$' }, 'msku')).toEqual([
      ': must match ^[A-Z]{4}[0-9]{7}$',
    ]);
    expect(messages({ pattern: '(' }, 'x')).toEqual([': the schema has an invalid "pattern"']);
  });

  it('checks numbers at their bounds', () => {
    const schema: JsonSchema = { type: 'integer', minimum: 1, maximum: 10 };
    expect([0, 1, 10, 11].map((value) => valid(schema, value))).toEqual([false, true, true, false]);
    const exclusive: JsonSchema = { type: 'number', exclusiveMinimum: 0, exclusiveMaximum: 1 };
    expect([0, 0.5, 1].map((value) => valid(exclusive, value))).toEqual([false, true, false]);
  });

  it('checks arrays: items, size and contains', () => {
    const schema: JsonSchema = { type: 'array', minItems: 1, maxItems: 2, items: { type: 'integer' } };
    expect(valid(schema, [1])).toBe(true);
    expect(messages(schema, [])).toEqual([': must have at least 1 element(s)']);
    expect(messages(schema, [1, 2, 3])).toEqual([': must have at most 2 element(s)']);
    expect(messages(schema, [1, 'x'])).toEqual(['/1: must be of type integer, not string']);
    expect(valid({ contains: { const: 'x' } }, ['a', 'x'])).toBe(true);
    expect(valid({ contains: { const: 'x' } }, ['a'])).toBe(false);
  });

  it('checks objects: required, properties and additional properties', () => {
    const schema: JsonSchema = {
      type: 'object',
      required: ['a'],
      properties: { a: { type: 'integer', minimum: 1 }, b: { type: 'string' } },
      additionalProperties: false,
    };
    expect(valid(schema, { a: 1, b: 'x' })).toBe(true);
    expect(messages(schema, { a: 0, c: 1 })).toEqual([
      '/a: must be at least 1',
      '/c: is not an allowed property',
    ]);
    expect(messages(schema, {})).toEqual(['/a: is required']);
    expect(valid({ additionalProperties: { type: 'integer' } }, { x: 1, y: 2 })).toBe(true);
    expect(messages({ additionalProperties: { type: 'integer' } }, { x: 'no' })).toEqual([
      '/x: must be of type integer, not string',
    ]);
    expect(valid({ type: 'object', properties: { a: { type: 'string' } } }, { anything: [1] })).toBe(true);
  });

  it('does not take an inherited name for a property of the value or the schema', () => {
    const schema: JsonSchema = {
      type: 'object',
      required: ['toString'],
      properties: {},
      additionalProperties: false,
    };
    expect(messages(schema, {})).toEqual(['/toString: is required']);
    expect(
      messages({ type: 'object', additionalProperties: false, properties: {} }, { constructor: 1 }),
    ).toEqual(['/constructor: is not an allowed property']);
  });

  it('checks allOf, anyOf, oneOf and not', () => {
    expect(valid({ allOf: [{ type: 'integer' }, { minimum: 5 }] }, 7)).toBe(true);
    expect(valid({ allOf: [{ type: 'integer' }, { minimum: 5 }] }, 3)).toBe(false);
    expect(valid({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, 3)).toBe(true);
    expect(valid({ anyOf: [{ type: 'string' }, { type: 'integer' }] }, 3.5)).toBe(false);
    expect(valid({ oneOf: [{ type: 'integer' }, { minimum: 5 }] }, 3)).toBe(true);
    expect(messages({ oneOf: [{ type: 'integer' }, { minimum: 5 }] }, 7)).toEqual([
      ': must match exactly one alternative in "oneOf", but matches 2',
    ]);
    expect(valid({ not: { type: 'string' } }, 1)).toBe(true);
    expect(valid({ not: { type: 'string' } }, 'x')).toBe(false);
    expect(messages({ anyOf: [] }, 1)).toEqual([': the schema keyword "anyOf" must be a non-empty list']);
  });

  it('checks if, then and else', () => {
    const schema: JsonSchema = {
      type: 'object',
      if: { properties: { kind: { const: 'fee' } }, required: ['kind'] },
      // biome-ignore lint/suspicious/noThenProperty: "then" is the JSON Schema keyword under test
      then: { required: ['amountMinor'] },
      else: { required: ['note'] },
    };
    expect(valid(schema, { kind: 'fee', amountMinor: 1 })).toBe(true);
    expect(messages(schema, { kind: 'fee' })).toEqual(['/amountMinor: is required']);
    expect(messages(schema, { kind: 'other' })).toEqual(['/note: is required']);
  });

  it('follows a reference inside the document, also a recursive one', () => {
    const schema: JsonSchema = {
      $defs: {
        node: {
          type: 'object',
          required: ['name'],
          properties: {
            name: { type: 'string' },
            children: { type: 'array', items: { $ref: '#/$defs/node' } },
          },
        },
      },
      $ref: '#/$defs/node',
    };
    expect(valid(schema, { name: 'a', children: [{ name: 'b', children: [{ name: 'c' }] }] })).toBe(true);
    expect(messages(schema, { name: 'a', children: [{ name: 'b', children: [{}] }] })).toEqual([
      '/children/0/children/0/name: is required',
    ]);
    expect(valid({ $defs: { 'a/b~c': { type: 'integer' } }, $ref: '#/$defs/a~1b~0c' }, 3)).toBe(true);
  });

  it('stops a reference that never ends instead of recursing for ever', () => {
    expect(messages({ $ref: '#' }, 1)).toEqual([': the schema refers to itself without end']);
  });

  it('accepts boolean schemas and annotations', () => {
    expect(valid({ items: true }, [{ anything: 1 }])).toBe(true);
    expect(messages({ properties: { secret: false } }, { secret: 1 })).toEqual([
      '/secret: no value is allowed here',
    ]);
    expect(valid({ properties: { secret: false } }, {})).toBe(true);
    expect(
      valid(
        { title: 'T', description: 'D', format: 'date-time', default: 1, examples: [1], $comment: 'c' },
        'x',
      ),
    ).toBe(true);
  });

  it('fails closed on what it does not implement: no value passes', () => {
    const unsupported: JsonSchema[] = [
      { uniqueItems: true },
      { multipleOf: 5 },
      { patternProperties: { '^a': {} } },
      { dependentRequired: { a: ['b'] } },
      { prefixItems: [{ type: 'string' }] },
      { $ref: 'https://example.com/schema.json' },
      { $ref: '#/$defs/missing' },
      { type: 'text' },
      { type: [] },
      { properties: { a: { minProperties: 1 } } },
    ];
    for (const schema of unsupported) {
      const value: JsonValue = Object.hasOwn(schema, 'properties') ? { a: {} } : [];
      expect(valid(schema, value), JSON.stringify(schema)).toBe(false);
    }
    expect(messages({ uniqueItems: true }, [1, 1])).toEqual([
      ': the schema keyword "uniqueItems" is not supported',
    ]);
  });
});

describe('checkSchemaSupported', () => {
  it('accepts the schemas the platform ships: every tool input and every agent output', () => {
    for (const descriptor of DEMO_TOOL_CATALOGUE) {
      expect(checkSchemaSupported(descriptor.inputSchema), descriptor.mcpName).toEqual([]);
    }
    for (const agent of compiledBundle().agents) {
      expect(checkSchemaSupported(agent.outputSchema), agent.ref).toEqual([]);
    }
  });

  it('finds an unsupported keyword wherever it is nested, with its pointer', () => {
    const schema: JsonSchema = {
      type: 'object',
      properties: {
        list: {
          type: 'array',
          items: { type: 'object', properties: { code: { type: 'string', multipleOf: 2 } } },
        },
        either: { anyOf: [{ type: 'string' }, { uniqueItems: true }] },
      },
      additionalProperties: { patternProperties: {} },
      $defs: { thing: { not: { minProperties: 1 } } },
    };
    expect(checkSchemaSupported(schema).map((problem) => problem.path)).toEqual([
      '/properties/list/items/properties/code/multipleOf',
      '/properties/either/anyOf/1/uniqueItems',
      '/additionalProperties/patternProperties',
      '/$defs/thing/not/minProperties',
    ]);
  });

  it('does not mistake a property that is named like a keyword for one', () => {
    expect(
      checkSchemaSupported({
        type: 'object',
        properties: { uniqueItems: { type: 'boolean' }, format: { type: 'string' } },
      }),
    ).toEqual([]);
  });

  it('finds a reference to another document and one that points at nothing', () => {
    expect(checkSchemaSupported({ $ref: 'other.json#/a' })).toEqual([
      { path: '/$ref', message: 'only a reference inside the same document ("#/...") is supported' },
    ]);
    expect(checkSchemaSupported({ properties: { a: { $ref: '#/$defs/nope' } } })).toEqual([
      { path: '/properties/a/$ref', message: 'the reference #/$defs/nope points at nothing in the schema' },
    ]);
    expect(checkSchemaSupported({ $defs: { a: { type: 'string' } }, $ref: '#/$defs/a' })).toEqual([]);
  });
});
