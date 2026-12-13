import { describe, expect, it } from 'vitest';
import { base32Decode, hotp, timeStep, totp, totpAtStep } from '../src/lib/totp.ts';

// RFC 6238, Appendix B: the SHA-1 seed is the ASCII string "12345678901234567890".
const RFC_SECRET_BASE32 = 'GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ';
const RFC_VECTORS: readonly [seconds: number, code: string][] = [
  [59, '94287082'],
  [1111111109, '07081804'],
  [1111111111, '14050471'],
  [1234567890, '89005924'],
  [2000000000, '69279037'],
  [20000000000, '65353130'],
];

describe('TOTP (RFC 6238, HMAC-SHA1)', () => {
  it('decodes the RFC seed from base32', () => {
    expect(base32Decode(RFC_SECRET_BASE32).toString('ascii')).toBe('12345678901234567890');
  });

  it.each(RFC_VECTORS)('gives the RFC 6238 8-digit code at %i s', (seconds, code) => {
    expect(totp(RFC_SECRET_BASE32, seconds * 1000, 8)).toBe(code);
  });

  it.each(RFC_VECTORS)(
    'gives the last six digits for the 6-digit code Cognito expects at %i s',
    (seconds, code) => {
      expect(totp(RFC_SECRET_BASE32, seconds * 1000)).toBe(code.slice(-6));
    },
  );

  it('keeps leading zeros', () => {
    expect(totp(RFC_SECRET_BASE32, 1111111109 * 1000)).toBe('081804');
  });

  it('matches the RFC 4226 HOTP vectors for counters 0 and 1', () => {
    const key = Buffer.from('12345678901234567890', 'ascii');
    expect(hotp(key, 0)).toBe('755224');
    expect(hotp(key, 1)).toBe('287082');
    expect(totpAtStep(key, 1)).toBe('287082');
  });

  it('uses 30-second steps', () => {
    expect(timeStep(59_000)).toBe(1);
    expect(timeStep(60_000)).toBe(2);
    expect(timeStep(29_999)).toBe(0);
  });

  it('accepts lower case, spaces and padding, as secrets are shown to people', () => {
    expect(base32Decode('gezd gnbv gy3t qojq====').toString('ascii')).toBe('1234567890');
  });

  it('refuses characters outside the base32 alphabet', () => {
    expect(() => base32Decode('GEZDGNB1')).toThrow(/base32/);
  });
});
