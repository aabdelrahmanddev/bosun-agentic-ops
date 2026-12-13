import {
  canonicalJson,
  decodeSignedEnvelope,
  encodeSignedEnvelope,
  type JsonObject,
  JsonObjectSchema,
} from '@bosun/contracts';
import { fromBase64Url, toBase64Url, utf8Bytes, utf8Text } from './hashing.ts';
import type { Signer, Verifier } from './ports.ts';

/**
 * The signed envelope shared by run contexts and approval tokens: `<payload>.<kid>.<sig>`, where the payload
 * is the base64url of the claims as canonical JSON and the signature covers the ASCII bytes of that segment.
 */

/**
 * Signs claims and returns the compact form for a header. The claims are parsed as JSON first, so a value
 * that JSON cannot carry is an error here and not a silent difference between what was signed and sent.
 */
export async function signClaims(
  signer: Signer,
  claims: Readonly<Record<string, unknown>>,
  signal?: AbortSignal,
): Promise<string> {
  const payload = toBase64Url(utf8Bytes(canonicalJson(JsonObjectSchema.parse(claims))));
  const signature = await signer.sign(utf8Bytes(payload), signal);
  return encodeSignedEnvelope({ payload, kid: signer.keyId, sig: toBase64Url(signature) });
}

export type OpenedEnvelope =
  | { readonly ok: true; readonly claims: JsonObject }
  | {
      readonly ok: false;
      /**
       * - `malformed`: not three well-formed segments, or the payload is not a JSON object.
       * - `bad_signature`: the verifier answered no.
       * - `verifier_error`: the verifier could not answer. Treated exactly like a refusal.
       */
      readonly reason: 'malformed' | 'bad_signature' | 'verifier_error';
    };

/**
 * Checks the signature, then decodes the claims. The order matters: nothing in the payload is read, not
 * even its `typ`, before the signature has been verified. Never throws.
 */
export async function openEnvelope(
  verifier: Verifier,
  compact: string,
  signal?: AbortSignal,
): Promise<OpenedEnvelope> {
  let payload: string;
  let keyId: string;
  let signature: Uint8Array;
  try {
    const envelope = decodeSignedEnvelope(compact);
    payload = envelope.payload;
    keyId = envelope.kid;
    signature = fromBase64Url(envelope.sig);
  } catch {
    return { ok: false, reason: 'malformed' };
  }

  let verified: boolean;
  try {
    verified = await verifier.verify({ keyId, message: utf8Bytes(payload), signature }, signal);
  } catch {
    return { ok: false, reason: 'verifier_error' };
  }
  // Only the literal `true` passes, so a verifier that answers with anything else by mistake still denies.
  if (verified !== true) return { ok: false, reason: 'bad_signature' };

  try {
    const claims = JsonObjectSchema.safeParse(JSON.parse(utf8Text(fromBase64Url(payload))));
    return claims.success ? { ok: true, claims: claims.data } : { ok: false, reason: 'malformed' };
  } catch {
    return { ok: false, reason: 'malformed' };
  }
}
