import { AUDIT_GENESIS_HASH, type AuditRecord, Sha256HexSchema } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { type AuditEntry, appendRecord, sha256Hex, verifyChain } from '../src/index.ts';
import { OTHER_RUN_ID, OTHER_TENANT, RUN_ID, TENANT } from './support/fixtures.ts';

const entry = (index: number, overrides: Partial<AuditEntry> = {}): AuditEntry => ({
  tenantId: TENANT,
  environment: 'test',
  runId: RUN_ID,
  time: `2026-12-13T10:15:${String(index).padStart(2, '0')}.000Z`,
  type: index % 2 === 0 ? 'tool.called' : 'policy.decision',
  body: { stepId: 'post-fees', n: index, actionHash: sha256Hex(`action-${index}`) },
  ...overrides,
});

function chain(length: number, overrides: Partial<AuditEntry> = {}): AuditRecord[] {
  const records: AuditRecord[] = [];
  for (let index = 0; index < length; index += 1) {
    records.push(appendRecord(records.at(-1), entry(index, overrides)));
  }
  return records;
}

const at = (records: readonly AuditRecord[], index: number): AuditRecord => {
  const record = records[index];
  if (record === undefined) throw new Error(`no record ${index}`);
  return record;
};

describe('appendRecord', () => {
  it('starts a chain at index 0 from the genesis hash and links every record to the one before', () => {
    const records = chain(4);
    expect(at(records, 0).index).toBe(0);
    expect(at(records, 0).prevHash).toBe(AUDIT_GENESIS_HASH);
    for (let index = 1; index < records.length; index += 1) {
      expect(at(records, index).index).toBe(index);
      expect(at(records, index).prevHash).toBe(at(records, index - 1).hash);
    }
    expect(new Set(records.map((record) => record.hash)).size).toBe(4);
  });

  it('is deterministic: the same entries give the same hashes, whatever the key order of a body', () => {
    expect(chain(3)).toEqual(chain(3));
    const first = appendRecord(undefined, entry(0, { body: { a: 1, b: { c: 2, d: 3 } } }));
    const second = appendRecord(undefined, entry(0, { body: { b: { d: 3, c: 2 }, a: 1 } }));
    expect(second.hash).toBe(first.hash);
  });

  it('gives a different hash when any field differs', () => {
    const base = appendRecord(undefined, entry(0));
    const variants: Partial<AuditEntry>[] = [
      { tenantId: OTHER_TENANT },
      { environment: 'prod' },
      { runId: OTHER_RUN_ID },
      { time: '2026-12-13T10:15:00.001Z' },
      { type: 'tool.replayed' },
      { body: { stepId: 'post-fees', n: 0, actionHash: sha256Hex('action-1') } },
    ];
    for (const overrides of variants) {
      expect(appendRecord(undefined, entry(0, overrides)).hash, JSON.stringify(overrides)).not.toBe(
        base.hash,
      );
    }
  });

  it('refuses to continue the chain of another run, tenant or environment', () => {
    const [first] = chain(1);
    for (const overrides of [
      { runId: OTHER_RUN_ID },
      { tenantId: OTHER_TENANT },
      { environment: 'prod' as const },
    ]) {
      expect(() => appendRecord(first, entry(1, overrides))).toThrowError(/same run/);
    }
  });
});

describe('verifyChain', () => {
  it('verifies an intact chain and answers its final hash', () => {
    const records = chain(6);
    expect(verifyChain(records)).toEqual({ verified: true, recordCount: 6, chainHash: at(records, 5).hash });
    expect(verifyChain(records, at(records, 5).hash).verified).toBe(true);
    expect(verifyChain([])).toEqual({ verified: true, recordCount: 0, chainHash: undefined });
  });

  it('verifies records that went through JSON, as they do when read from objects', () => {
    const records: unknown = JSON.parse(JSON.stringify(chain(3)));
    expect(Array.isArray(records) && verifyChain(records).verified).toBe(true);
  });

  it('finds a changed record at its own position', () => {
    for (const position of [0, 2, 5]) {
      const records = chain(6);
      const target = at(records, position);
      records[position] = { ...target, body: { ...target.body, n: 99 } };
      expect(verifyChain(records)).toEqual({
        verified: false,
        recordCount: 6,
        brokenAt: position,
        reason: 'hash_mismatch',
      });
    }
  });

  it('finds a change to any field, not only the body', () => {
    const changes: ((record: AuditRecord) => AuditRecord)[] = [
      (record) => ({ ...record, time: '2026-12-13T11:00:00.000Z' }),
      (record) => ({ ...record, type: 'approval.decided' }),
      (record) => ({ ...record, environment: 'prod' }),
      (record) => ({ ...record, hash: sha256Hex('forged') }),
    ];
    for (const change of changes) {
      const records = chain(4);
      records[2] = change(at(records, 2));
      const result = verifyChain(records);
      expect(result.verified).toBe(false);
      if (!result.verified) expect(result.brokenAt).toBeLessThanOrEqual(3);
    }
  });

  it('finds a changed record whose hash was recomputed, at the record after it', () => {
    const records = chain(5);
    // The forger rewrites record 2 completely, with a correct hash of its own, but cannot rewrite record 3.
    records[2] = appendRecord(
      at(records, 1),
      entry(2, { body: { stepId: 'post-fees', n: 2, forged: true } }),
    );
    expect(verifyChain(records)).toMatchObject({ verified: false, brokenAt: 3, reason: 'broken_link' });
  });

  it('finds a removed record, a repeated record and two swapped records', () => {
    const records = chain(5);
    const removed = records.filter((_record, index) => index !== 2);
    expect(verifyChain(removed)).toMatchObject({ verified: false, brokenAt: 2, reason: 'wrong_index' });
    const repeated = [...records.slice(0, 3), at(records, 2), ...records.slice(3)];
    expect(verifyChain(repeated)).toMatchObject({ verified: false, brokenAt: 3, reason: 'wrong_index' });
    const swapped = [at(records, 0), at(records, 2), at(records, 1), at(records, 3), at(records, 4)];
    expect(verifyChain(swapped)).toMatchObject({ verified: false, brokenAt: 1, reason: 'wrong_index' });
    expect(verifyChain(records.slice(1))).toMatchObject({
      verified: false,
      brokenAt: 0,
      reason: 'wrong_index',
    });
  });

  it('finds a record renumbered to hide a gap', () => {
    const records = chain(4);
    const renumbered = [at(records, 0), at(records, 1), { ...at(records, 3), index: 2 }];
    expect(verifyChain(renumbered)).toMatchObject({ verified: false, brokenAt: 2, reason: 'broken_link' });
  });

  it('finds a record of another run spliced in', () => {
    const records = chain(3);
    const other = chain(3, { runId: OTHER_RUN_ID });
    expect(verifyChain([at(records, 0), at(other, 1), at(records, 2)])).toMatchObject({
      verified: false,
      brokenAt: 1,
      reason: 'wrong_run',
    });
  });

  it('finds a cut-off end only with the final hash the registry holds', () => {
    const records = chain(5);
    const finalHash = at(records, 4).hash;
    const truncated = records.slice(0, 3);
    expect(verifyChain(truncated).verified).toBe(true);
    expect(verifyChain(truncated, finalHash)).toEqual({
      verified: false,
      recordCount: 3,
      brokenAt: 3,
      reason: 'final_hash_mismatch',
    });
    expect(verifyChain([], finalHash)).toMatchObject({
      verified: false,
      brokenAt: 0,
      reason: 'final_hash_mismatch',
    });
    expect(verifyChain(records, Sha256HexSchema.parse('f'.repeat(64)))).toMatchObject({
      verified: false,
      brokenAt: 5,
      reason: 'final_hash_mismatch',
    });
  });

  it('treats anything that is not an audit record as a break', () => {
    const records = chain(3);
    const { hash: _hash, ...withoutHash } = at(records, 1);
    for (const junk of [null, 'record', 7, {}, withoutHash, { ...at(records, 1), extra: true }]) {
      expect(verifyChain([at(records, 0), junk, at(records, 2)])).toMatchObject({
        verified: false,
        brokenAt: 1,
        reason: 'malformed',
      });
    }
  });
});
