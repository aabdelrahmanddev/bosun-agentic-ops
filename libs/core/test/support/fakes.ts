import { createHmac, timingSafeEqual } from 'node:crypto';
import type { Environment, TenantId } from '@bosun/contracts';
import type { Clock, NonceStore, Random, RandomBytes, Signer, Sleep, Verifier } from '../../src/index.ts';

/** In-memory stand-ins for the ports of `@bosun/core`. Nothing here touches a real clock, key or network. */

export const T0 = '2026-12-13T10:15:00.000Z';

export class FakeClock implements Clock {
  private millis: number;

  constructor(start: string = T0) {
    this.millis = Date.parse(start);
  }

  now(): Date {
    return new Date(this.millis);
  }

  advanceSeconds(seconds: number): void {
    this.millis += seconds * 1000;
  }

  advanceMillis(milliseconds: number): void {
    this.millis += milliseconds;
  }
}

/** A small seeded generator (mulberry32), so that a failing random test can be repeated from its seed. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = state;
    mixed = Math.imul(mixed ^ (mixed >>> 15), mixed | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

/** Deterministic "random" bytes: a counter, so every nonce in a test is different and predictable. */
export class CountingBytes implements RandomBytes {
  private counter = 0;

  bytes(length: number): Uint8Array {
    this.counter += 1;
    return Uint8Array.from({ length }, (_unused, index) => (this.counter * 31 + index * 7) % 256);
  }
}

/** A sleep that returns at once, advances the fake clock and records what it was asked to wait. */
export function recordingSleep(clock?: FakeClock): { sleep: Sleep; waits: number[] } {
  const waits: number[] = [];
  return {
    waits,
    sleep: (milliseconds) => {
      waits.push(milliseconds);
      clock?.advanceMillis(milliseconds);
      return Promise.resolve();
    },
  };
}

/**
 * A signer and verifier over an HMAC with a per-key secret. It stands in for the KMS key pair: the property
 * the tests need is only that a signature verifies for the same key and message and for nothing else.
 */
export class FakeKeys implements Verifier {
  private readonly secrets = new Map<string, string>();
  /** When set, `verify` throws: the verifier is unreachable. */
  failure: Error | undefined;

  signer(keyId: string): Signer {
    this.secrets.set(keyId, `secret-of-${keyId}`);
    return {
      keyId,
      sign: (message) => Promise.resolve(this.mac(keyId, message)),
    };
  }

  /** A signer whose key this verifier does not hold: what a token signed by anyone else looks like. */
  foreignSigner(keyId: string): Signer {
    return {
      keyId,
      sign: (message) =>
        Promise.resolve(new Uint8Array(createHmac('sha256', 'someone-else').update(message).digest())),
    };
  }

  verify(input: { keyId: string; message: Uint8Array; signature: Uint8Array }): Promise<boolean> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    if (!this.secrets.has(input.keyId)) return Promise.resolve(false);
    const expected = this.mac(input.keyId, input.message);
    return Promise.resolve(
      expected.length === input.signature.length && timingSafeEqual(expected, input.signature),
    );
  }

  private mac(keyId: string, message: Uint8Array): Uint8Array {
    const secret = this.secrets.get(keyId) ?? '';
    return new Uint8Array(createHmac('sha256', secret).update(message).digest());
  }
}

/** The nonce table: first use wins, and the same use again is accepted. */
export class MemoryNonceStore implements NonceStore {
  private readonly used = new Map<string, string>();
  failure: Error | undefined;

  burn(use: {
    tenantId: TenantId;
    environment: Environment;
    nonce: string;
    usedFor: string;
    expiresAt: number;
  }): Promise<boolean> {
    if (this.failure !== undefined) return Promise.reject(this.failure);
    const key = `${use.tenantId}#${use.environment}#${use.nonce}`;
    const held = this.used.get(key);
    if (held === undefined) {
      this.used.set(key, use.usedFor);
      return Promise.resolve(true);
    }
    return Promise.resolve(held === use.usedFor);
  }

  get size(): number {
    return this.used.size;
  }
}
