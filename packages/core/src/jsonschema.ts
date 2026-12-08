import AjvImport from 'ajv';
import addFormatsImport from 'ajv-formats';
import { hashOf } from './util';

// ajv and ajv-formats are CommonJS; normalise default-export interop across Node ESM, tsx and bundlers.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const AjvCtor: any = (AjvImport as any).default ?? AjvImport;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const addFormats: any = (addFormatsImport as any).default ?? addFormatsImport;

const ajv = new AjvCtor({ allErrors: true, strict: false, coerceTypes: false });
addFormats(ajv);

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const cache = new Map<string, any>();

export type JsonSchema = Record<string, unknown>;

export function validateJsonSchema(schema: JsonSchema, data: unknown): { ok: boolean; errors: string[] } {
  const key = hashOf(schema);
  let validate = cache.get(key);
  if (!validate) {
    validate = ajv.compile(schema);
    cache.set(key, validate);
  }
  const ok = validate(data) as boolean;
  const errors = ok
    ? []
    : ((validate.errors ?? []) as Array<{ instancePath?: string; message?: string; params?: unknown }>).map(
        (e) => `${e.instancePath || '(root)'} ${e.message ?? 'is invalid'}`,
      );
  return { ok, errors };
}

export function checkJsonSchema(schema: unknown): { ok: boolean; error?: string } {
  if (!schema || typeof schema !== 'object') return { ok: false, error: 'schema must be an object' };
  try {
    ajv.compile(schema);
    return { ok: true };
  } catch (e) {
    return { ok: false, error: (e as Error).message };
  }
}
