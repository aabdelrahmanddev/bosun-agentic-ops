import { createPublicKey, type KeyObject, verify } from 'node:crypto';
import type { Verifier } from '@bosun/core';

/**
 * Verifies run-context signatures locally with the cell's public key, as the deployer configured it in
 * `RUN_CONTEXT_PUBLIC_KEY` (base64 of the DER SubjectPublicKeyInfo that KMS `GetPublicKey` returns).
 *
 * KMS signs with `ECDSA_SHA_256` on a P-256 key and returns a DER-encoded signature, hence `dsaEncoding: 'der'`.
 * Verifying locally rather than calling KMS `Verify` keeps the decision path free of a network dependency and
 * the execution role free of a KMS grant.
 *
 * The envelope's `kid` is not used to choose a key: the host holds exactly one key and never fetches a key a
 * token names, so a token signed by any other key fails the signature check whatever its `kid` says.
 */
export function createPublicKeyVerifier(publicKeyBase64: string): Verifier {
  const key: KeyObject = createPublicKey({
    key: Buffer.from(publicKeyBase64, 'base64'),
    format: 'der',
    type: 'spki',
  });
  if (key.asymmetricKeyType !== 'ec' || key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') {
    throw new Error('RUN_CONTEXT_PUBLIC_KEY is not a P-256 public key');
  }
  return {
    verify: async ({ message, signature }) =>
      verify('sha256', message, { key, dsaEncoding: 'der' }, signature),
  };
}
