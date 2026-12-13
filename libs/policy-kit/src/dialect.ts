import { PolicyKitError } from './errors.ts';
import type { HistoryScope } from './types.ts';

/**
 * Policy files are written for Policy in AgentCore, in the form its documentation shows. The Dogwood package
 * (`@aws/dogwood-wasm` 1.2.0) is a reference build, and its live authorizer differs from that form in two
 * places that were found by experiment, not by reading documentation:
 *
 * 1. An event's entities carry attributes and parents only; there is no way to supply entity **tags**. A
 *    condition `principal.getTag("scope")` therefore evaluates as if the tag were missing.
 * 2. The event schema names the resource field `callerResource` and fills it from the event. The AgentCore
 *    examples name it `eventResource`. A field with any other name cannot be filled through the bindings.
 *
 * So policies are validated in their original text (against a schema with tags and an event schema that
 * declares `eventResource`), and for evaluation of sets that contain a temporal policy they are rewritten
 * into the local form below. Both rewrites are one-to-one renamings: a tag read with a literal key becomes
 * an optional attribute read with the same key, and the field is renamed. Anything outside these two exact
 * patterns is refused, so a policy the rewrite does not cover is never evaluated wrongly; it denies.
 *
 * Sets without a temporal policy never come here: they are evaluated by Cedar itself, with real tags.
 */

const STRING_LITERAL = String.raw`"(?:[^"\\]|\\.)*"`;

/**
 * One pass over the text. Comments and string literals come first in the alternation so that nothing inside
 * them is rewritten; Cedar has line comments only.
 */
const TOKEN = new RegExp(
  [
    String.raw`(?<comment>//[^\n]*)`,
    String.raw`(?<tagAccess>\bprincipal\s*\.\s*(?<tagFn>hasTag|getTag)\s*\(\s*(?<tagKey>${STRING_LITERAL})\s*\))`,
    String.raw`(?<eventResource>\beventResource\b(?=\s*:))`,
    String.raw`(?<otherTagUse>\b(?:hasTag|getTag)\b)`,
    `(?<string>${STRING_LITERAL})`,
  ].join('|'),
  'g',
);

export interface LocalForm {
  /** The policy in the form the local Dogwood evaluator accepts. */
  readonly text: string;
  /** The tag keys the policy reads, as written between the quotes. They become optional attributes. */
  readonly tagKeys: readonly string[];
}

/** Rewrites one policy into the local form. Throws `unsupported_locally` for a tag use it cannot rewrite. */
export function toLocalForm(text: string): LocalForm {
  const tagKeys = new Set<string>();
  let rewritten = '';
  let copiedUpTo = 0;
  for (const match of text.matchAll(TOKEN)) {
    const groups: Readonly<Record<string, string | undefined>> = match.groups ?? {};
    let replacement = match[0];
    const tagKey = groups.tagKey;
    if (tagKey !== undefined) {
      tagKeys.add(tagKey.slice(1, -1));
      // Parenthesised because `!principal has "k"` would parse as `(!principal) has "k"`.
      replacement = groups.tagFn === 'hasTag' ? `(principal has ${tagKey})` : `(principal[${tagKey}])`;
    } else if (groups.eventResource !== undefined) {
      replacement = 'callerResource';
    } else if (groups.otherTagUse !== undefined) {
      throw new PolicyKitError(
        'unsupported_locally',
        'only principal.hasTag("<literal>") and principal.getTag("<literal>") can be evaluated locally',
      );
    }
    rewritten += text.slice(copiedUpTo, match.index) + replacement;
    copiedUpTo = match.index + match[0].length;
  }
  return { text: rewritten + text.slice(copiedUpTo), tagKeys: [...tagKeys].sort() };
}

/** The principal declaration of the local schema: one optional String attribute per tag key in use. */
export function localPrincipalDeclaration(tagKeys: readonly string[]): string {
  if (tagKeys.length === 0) return 'entity OAuthUser;';
  const attributes = tagKeys.map((key) => `"${key}"?: String`).join(', ');
  return `entity OAuthUser = { ${attributes} };`;
}

/**
 * The event schema: which events exist and which fields a temporal predicate may match on. It is the
 * package's default schema with two parameters.
 *
 * `resourceField` is `eventResource` for validating original policy text and `callerResource` for
 * evaluating the local form. The AgentCore event schema itself is not published; `eventResource` and the
 * `request` / `response` kinds are taken from the two examples in `docs/reference/aws-interfaces.md`.
 *
 * `history` decides whether a temporal predicate sees only the calls of the request's principal (the `pin`,
 * which is the package default) or every call of the session.
 */
export function eventSchema(
  resourceField: 'eventResource' | 'callerResource',
  history: HistoryScope,
): string {
  const principalField =
    history === 'principal'
      ? 'pin callerPrincipal: principalType(A) = principal,'
      : 'callerPrincipal: principalType(A),';
  const fields = (withOutputs: boolean): string =>
    [
      '    ...inputs(A),',
      ...(withOutputs ? ['    ...outputs(A),'] : []),
      `    ${principalField}`,
      `    ${resourceField}: resourceType(A),`,
      '    requestId: String,',
      '    sessionId: String,',
    ].join('\n');
  return [
    `decision event <A>::request {\n${fields(false)}\n}`,
    `event <A>::response {\n${fields(true)}\n}`,
    `event <A>::error {\n${fields(false)}\n}`,
  ].join('\n');
}
