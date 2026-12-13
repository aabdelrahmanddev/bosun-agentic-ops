import { randomBytes } from 'node:crypto';

/**
 * Identifiers the control plane mints: a prefix and a ULID (Crockford base32: 48 bits of time, 80 random bits).
 * Sortable by creation, unguessable, and of the form the contracts' id schemas check.
 */
const CROCKFORD = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

export function ulid(now: Date): string {
  let time = now.getTime();
  let timePart = '';
  for (let index = 0; index < 10; index += 1) {
    timePart = CROCKFORD.charAt(time % 32) + timePart;
    time = Math.floor(time / 32);
  }
  const random = randomBytes(16);
  let randomPart = '';
  for (let index = 0; index < 16; index += 1) {
    randomPart += CROCKFORD.charAt((random[index] ?? 0) % 32);
  }
  return timePart + randomPart;
}

export type IdPrefix =
  'run' | 'apr' | 'opr' | 'pol' | 'con' | 'hk' | 'cpp' | 'imp' | 'evl' | 'obx' | 'aud' | 'prm' | 'mdl';

export function newId(prefix: IdPrefix, now: Date): string {
  return `${prefix}_${ulid(now)}`;
}

/** A random secret of 32 bytes as hex, for webhook signing keys. */
export function newSecret(): string {
  return randomBytes(32).toString('hex');
}
