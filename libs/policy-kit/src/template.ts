import { PolicyKitError } from './errors.ts';

const PLACEHOLDER = /\{\{([^{}]*)\}\}/g;
const PLACEHOLDER_NAME = /^[A-Za-z][A-Za-z0-9]*$/;

/**
 * Values go inside Cedar string literals (an entity id such as a gateway ARN). A quote, a backslash or a
 * line break in a value would end the literal and let the value rewrite the policy, so such values are
 * refused instead of escaped.
 */
const UNSAFE_VALUE = /["\\\r\n{}]/;

/**
 * Fills `{{name}}` placeholders. Strict in both directions: a placeholder without a value, a value without
 * a placeholder, and any `{{` left over are errors. A policy whose placeholder was silently left in would
 * parse and then never match, which for a `forbid` means it protects nothing. The price is that policy text
 * cannot contain a literal `{{`; a nested record is written `{ {`.
 */
export function renderTemplate(text: string, vars: Readonly<Record<string, string>>): string {
  const used = new Set<string>();
  const rendered = text.replace(PLACEHOLDER, (_match, rawName: string) => {
    const name = rawName.trim();
    if (!PLACEHOLDER_NAME.test(name)) {
      throw new PolicyKitError('template', `malformed placeholder "{{${rawName}}}"`);
    }
    const value = Object.hasOwn(vars, name) ? vars[name] : undefined;
    if (value === undefined) {
      throw new PolicyKitError('template', `no value for placeholder "{{${name}}}"`);
    }
    if (value.length === 0 || UNSAFE_VALUE.test(value)) {
      throw new PolicyKitError(
        'template',
        `the value for "{{${name}}}" is empty or contains a quote, backslash, brace or line break`,
      );
    }
    used.add(name);
    return value;
  });
  const unused = Object.keys(vars).filter((name) => !used.has(name));
  if (unused.length > 0) {
    throw new PolicyKitError('template', `the template has no placeholder for: ${unused.join(', ')}`);
  }
  if (hasPlaceholder(rendered)) {
    throw new PolicyKitError(
      'template',
      'the template contains a "{{" that is not a well-formed placeholder',
    );
  }
  return rendered;
}

/** True when the text still holds a placeholder, that is, it was never rendered. */
export function hasPlaceholder(text: string): boolean {
  return text.includes('{{');
}
