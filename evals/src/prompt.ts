import { randomBytes } from 'node:crypto';

/**
 * A per-invocation token for the delimiters of the untrusted-input block (`buildInputMessage` in
 * `libs/core/src/prompt.ts`). 128 bits: a document cannot guess it. It lives outside core, which takes no random
 * source.
 */
export function newDelimiterNonce(): string {
  return randomBytes(16).toString('hex');
}
