import { createHmac } from 'node:crypto';

/**
 * Time-based one-time passwords (RFC 6238 over RFC 4226, HMAC-SHA1), as an authenticator app computes them.
 * The demo users' second factor is a TOTP secret enrolled through Cognito; the runner answers the
 * `SOFTWARE_TOKEN_MFA` challenge with a code from here, so MFA stays on for automation too.
 */

export const TOTP_PERIOD_SECONDS = 30;
export const TOTP_DIGITS = 6;

const BASE32_ALPHABET = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

/** Decodes RFC 4648 base32, the encoding Cognito's `AssociateSoftwareToken` returns the secret in. */
export function base32Decode(text: string): Buffer {
  const clean = text.replace(/=+$/, '').replace(/\s+/g, '').toUpperCase();
  let bits = 0;
  let value = 0;
  const bytes: number[] = [];
  for (const char of clean) {
    const index = BASE32_ALPHABET.indexOf(char);
    if (index === -1) throw new Error('The TOTP secret is not valid base32.');
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      bytes.push((value >>> bits) & 0xff);
    }
  }
  return Buffer.from(bytes);
}

/** The RFC 6238 time step of an instant: whole periods since the Unix epoch. */
export function timeStep(epochMs: number, periodSeconds = TOTP_PERIOD_SECONDS): number {
  return Math.floor(epochMs / 1000 / periodSeconds);
}

/** RFC 4226 HOTP: dynamic truncation of HMAC-SHA1 over the 8-byte big-endian counter. */
export function hotp(key: Buffer, counter: number, digits = TOTP_DIGITS): string {
  const message = Buffer.alloc(8);
  message.writeBigUInt64BE(BigInt(counter));
  const digest = createHmac('sha1', key).update(message).digest();
  const offset = (digest[digest.length - 1] ?? 0) & 0x0f;
  const binary = digest.readUInt32BE(offset) & 0x7fffffff;
  return String(binary % 10 ** digits).padStart(digits, '0');
}

/** The code for a raw key at a time step. */
export function totpAtStep(key: Buffer, step: number, digits = TOTP_DIGITS): string {
  return hotp(key, step, digits);
}

/** The code for a base32 secret at an instant. */
export function totp(secretBase32: string, epochMs: number, digits = TOTP_DIGITS): string {
  return totpAtStep(base32Decode(secretBase32), timeStep(epochMs), digits);
}
