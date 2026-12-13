import { createHash } from 'node:crypto';
import { canonicalJson, type JsonValue, type Sha256Hex, Sha256HexSchema } from '@bosun/contracts';

/** SHA-256 of the UTF-8 bytes of a string, in lower-case hex. */
export function sha256Hex(text: string): Sha256Hex {
  return Sha256HexSchema.parse(createHash('sha256').update(text, 'utf8').digest('hex'));
}

/** SHA-256 of a value's canonical JSON: the content hash of every bundle part and record. */
export function hashJson(value: JsonValue): Sha256Hex {
  return sha256Hex(canonicalJson(value));
}

/** Base64url without padding, as the signed envelope carries its segments. */
export function toBase64Url(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('base64url');
}

export function fromBase64Url(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, 'base64url'));
}

export function utf8Bytes(text: string): Uint8Array {
  return new TextEncoder().encode(text);
}

/** Decodes UTF-8 strictly: malformed bytes throw instead of becoming replacement characters. */
export function utf8Text(bytes: Uint8Array): string {
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
