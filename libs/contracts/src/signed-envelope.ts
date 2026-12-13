import { z } from 'zod';
import { PlatformError } from './errors.ts';
import { Base64UrlSchema } from './primitives.ts';

/**
 * The compact signed envelope used for the run context and for approval tokens. Both travel in an HTTP
 * header, so the form is one line: `<payload>.<kid>.<sig>`.
 *
 * - `payload`: base64url of the UTF-8 bytes of the claims as canonical JSON (`canonicalJson` in `action.ts`).
 * - `kid`: the KMS key that signed it, as a key id, key ARN or alias name. None of these contains a ".".
 * - `sig`: base64url of the signature.
 *
 * The signature is computed over the ASCII bytes of the `payload` segment, with KMS `Sign` and
 * `SIGNING_ALGORITHM`. The verifier checks the signature first, then parses the claims and checks their
 * `typ`, so a token of one kind is never accepted as the other. Signing and verifying live in the services;
 * this file only fixes the wire form.
 */
export const SignedEnvelopeSchema = z.strictObject({
  payload: Base64UrlSchema,
  kid: z
    .string()
    .min(1)
    .max(256)
    .regex(/^[A-Za-z0-9:/_-]+$/, 'expected a KMS key id, ARN or alias'),
  sig: Base64UrlSchema,
});
export type SignedEnvelope = z.infer<typeof SignedEnvelopeSchema>;

/** KMS signing algorithm for both token kinds (an ECC_NIST_P256 key). */
export const SIGNING_ALGORITHM = 'ECDSA_SHA_256';

/** `typ` claim values. A verifier accepts only the kind it expects. */
export const TOKEN_TYPES = {
  runContext: 'bosun.run-context',
  approval: 'bosun.approval',
} as const;

export function encodeSignedEnvelope(envelope: SignedEnvelope): string {
  const { payload, kid, sig } = SignedEnvelopeSchema.parse(envelope);
  return `${payload}.${kid}.${sig}`;
}

/** Splits the compact form. Throws `unauthenticated` on any malformed input: the caller must deny. */
export function decodeSignedEnvelope(compact: string): SignedEnvelope {
  const [payload, kid, sig, ...rest] = compact.split('.');
  const parsed = SignedEnvelopeSchema.safeParse({ payload, kid, sig });
  if (!parsed.success || rest.length > 0) {
    throw new PlatformError('unauthenticated', 'Malformed signed token.');
  }
  return parsed.data;
}
