import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import type { Verifier } from '@bosun/core';

/**
 * The `Verifier` port over one public key the deployer configured (base64 of the DER SubjectPublicKeyInfo,
 * as KMS `GetPublicKey` returns it). KMS `ECDSA_SHA_256` signatures are DER-encoded, which is the default
 * encoding of `crypto.verify`.
 *
 * The envelope's `kid` is not used to choose a key: there is exactly one key per token kind, so a token can
 * only ever be checked against the key configured here, whatever it names. Nothing is fetched.
 */
export function publicKeyVerifier(publicKeyBase64: string): Verifier {
  // Parsed once, at start-up: a malformed key fails the cold start rather than every call.
  const key: KeyObject = createPublicKey({
    key: Buffer.from(publicKeyBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  return {
    verify: async ({ message, signature }) => verify('sha256', message, key, signature),
  };
}
