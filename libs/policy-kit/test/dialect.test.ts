import { checkEventSchema } from '@aws/dogwood-wasm';
import { describe, expect, it } from 'vitest';
import { eventSchema, localPrincipalDeclaration, toLocalForm } from '../src/dialect.ts';
import { PolicyKitError } from '../src/index.ts';

describe('toLocalForm', () => {
  it('turns a tag read with a literal key into an optional attribute read with the same key', () => {
    const local = toLocalForm(
      'when { principal.hasTag("scope") && principal . getTag( "scope" ) like "*lane.step*" && !principal.hasTag("role") }',
    );
    expect(local.text).toBe(
      'when { (principal has "scope") && (principal["scope"]) like "*lane.step*" && !(principal has "role") }',
    );
    expect(local.tagKeys).toEqual(['role', 'scope']);
  });

  it('renames the resource field of temporal predicates', () => {
    const local = toLocalForm('::request{ eventResource: resource, input.amountMinor: a }');
    expect(local.text).toBe('::request{ callerResource: resource, input.amountMinor: a }');
  });

  it('leaves comments and string literals alone', () => {
    const text = [
      '// principal.hasTag("scope") and eventResource: in a comment',
      'when { context.input.memo == "principal.getTag(\\"scope\\") eventResource: x" }',
    ].join('\n');
    expect(toLocalForm(text)).toEqual({ text, tagKeys: [] });
  });

  it('refuses a tag use it cannot rewrite, instead of evaluating it wrongly', () => {
    for (const text of [
      'when { principal.getTag(context.input.key) == "x" }',
      'when { resource.hasTag("scope") }',
      'when { context.input.owner.hasTag("scope") }',
    ]) {
      expect(() => toLocalForm(text)).toThrowError(PolicyKitError);
    }
  });
});

describe('local schema and event schema', () => {
  it('declares one optional attribute per tag key', () => {
    expect(localPrincipalDeclaration([])).toBe('entity OAuthUser;');
    expect(localPrincipalDeclaration(['role', 'scope'])).toBe(
      'entity OAuthUser = { "role"?: String, "scope"?: String };',
    );
  });

  it('produces event schemas the Dogwood frontend accepts, for both field names and both history scopes', () => {
    for (const field of ['eventResource', 'callerResource'] as const) {
      for (const history of ['principal', 'session'] as const) {
        expect(checkEventSchema(eventSchema(field, history)).ok).toBe(true);
      }
    }
    expect(eventSchema('callerResource', 'principal')).toContain('pin callerPrincipal');
    expect(eventSchema('callerResource', 'session')).not.toContain('pin ');
  });
});
