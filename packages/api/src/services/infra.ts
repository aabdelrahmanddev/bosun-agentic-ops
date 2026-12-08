import { createCipheriv, createDecipheriv, createHash, hkdfSync, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { GetObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3';
import { CreateSecretCommand, GetSecretValueCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { PlatformError, newId } from '@platform/core';
import type { Db } from '../db';

// ------------------------------------------------------------------------------------------------ clock
export interface Clock {
  now(): Date;
}
export const systemClock: Clock = { now: () => new Date() };
export class TestClock implements Clock {
  private t: number;
  constructor(start = Date.parse('2026-12-07T09:00:00Z')) {
    this.t = start;
  }
  now() {
    return new Date(this.t);
  }
  advance(ms: number) {
    this.t += ms;
  }
}

// ------------------------------------------------------------------------------------------------ secrets
/**
 * Credential storage port. Secrets are written once and only ever read by the credential broker inside the
 * tool gateway; APIs never return them and they never enter prompts, workflow definitions, logs or traces.
 */
export interface SecretStore {
  put(tenantId: string, purpose: string, value: Record<string, string>): Promise<string>;
  get(tenantId: string, ref: string): Promise<Record<string, string>>;
}

/**
 * Dev/test store: AES-256-GCM, key derived per tenant with HKDF from a master key (envelope-style), tenant id
 * bound as additional authenticated data, ciphertext in a row-level-secured table. A ciphertext copied into
 * another tenant cannot be read (RLS) and could not be decrypted (wrong key and AAD) even if it were.
 */
export class LocalSecretStore implements SecretStore {
  constructor(
    private readonly db: Db,
    private readonly masterKey: Buffer,
  ) {
    if (masterKey.length < 32) throw new Error('SECRETS_MASTER_KEY must be at least 32 bytes');
  }

  private key(tenantId: string): Buffer {
    return Buffer.from(hkdfSync('sha256', this.masterKey, Buffer.from(tenantId), Buffer.from('tenant-connection-secrets'), 32));
  }

  async put(tenantId: string, purpose: string, value: Record<string, string>): Promise<string> {
    const id = newId();
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', this.key(tenantId), iv);
    cipher.setAAD(Buffer.from(`${tenantId}:${id}`));
    const ct = Buffer.concat([cipher.update(JSON.stringify(value), 'utf8'), cipher.final()]);
    const blob = Buffer.concat([iv, cipher.getAuthTag(), ct]).toString('base64');
    await this.db.tenant(tenantId, (q) => q.q('insert into secrets (id, tenant_id, purpose, ciphertext) values ($1, $2, $3, $4)', [id, tenantId, purpose, blob]));
    return `local:${id}`;
  }

  async get(tenantId: string, ref: string): Promise<Record<string, string>> {
    const id = ref.replace(/^local:/, '');
    const row = await this.db.tenant(tenantId, (q) => q.one<{ ciphertext: string }>('select ciphertext from secrets where id = $1', [id]));
    if (!row) throw new PlatformError('NOT_FOUND', 'credential not found for this tenant');
    return LocalSecretStore.decrypt(this.key(tenantId), tenantId, id, row.ciphertext);
  }

  static decrypt(key: Buffer, tenantId: string, id: string, blob: string): Record<string, string> {
    const buf = Buffer.from(blob, 'base64');
    const decipher = createDecipheriv('aes-256-gcm', key, buf.subarray(0, 12));
    decipher.setAAD(Buffer.from(`${tenantId}:${id}`));
    decipher.setAuthTag(buf.subarray(12, 28));
    return JSON.parse(Buffer.concat([decipher.update(buf.subarray(28)), decipher.final()]).toString('utf8'));
  }

  /** test helper: attempt to decrypt a blob with another tenant's derived key */
  tryDecryptAs(tenantId: string, id: string, blob: string): Record<string, string> {
    return LocalSecretStore.decrypt(this.key(tenantId), tenantId, id, blob);
  }
}

/**
 * Production store: AWS Secrets Manager, one secret per connection under a tenant path, tagged TenantId.
 * IAM (CDK grantRuntime) only requires that a TenantId tag exists on the secret; the per-tenant check is the
 * exact name-prefix check in get(). Per-tenant ABAC (tag must equal a session tag) is a Phase 2 item.
 */
export class AwsSecretsManagerStore implements SecretStore {
  private readonly cache = new Map<string, { v: Record<string, string>; exp: number }>();
  constructor(
    private readonly prefix: string,
    private readonly kmsKeyId?: string,
    private readonly client = new SecretsManagerClient({}),
  ) {}

  async put(tenantId: string, purpose: string, value: Record<string, string>): Promise<string> {
    const name = `${this.prefix}/tenants/${tenantId}/${purpose}/${newId()}`;
    const res = await this.client.send(
      new CreateSecretCommand({ Name: name, SecretString: JSON.stringify(value), KmsKeyId: this.kmsKeyId, Tags: [{ Key: 'TenantId', Value: tenantId }] }),
    );
    return `aws:${res.ARN}`;
  }

  async get(tenantId: string, ref: string): Promise<Record<string, string>> {
    const arn = ref.replace(/^aws:/, '');
    // Exact ownership check on the secret *name* (the part after ":secret:"), not a substring of the whole ARN:
    // the name must start with this store's prefix and this tenant's path.
    const name = /^arn:aws[a-z-]*:secretsmanager:[^:]+:\d{12}:secret:(.+)$/.exec(arn)?.[1];
    if (!name || !name.startsWith(`${this.prefix}/tenants/${tenantId}/`)) throw new PlatformError('FORBIDDEN', 'credential does not belong to tenant');
    const hit = this.cache.get(arn);
    if (hit && hit.exp > Date.now()) return hit.v;
    const res = await this.client.send(new GetSecretValueCommand({ SecretId: arn }));
    const v = JSON.parse(res.SecretString ?? '{}');
    this.cache.set(arn, { v, exp: Date.now() + 300_000 });
    return v;
  }
}

// ------------------------------------------------------------------------------------------------ object storage
export interface ObjectStore {
  put(tenantId: string, key: string, body: Buffer, contentType: string): Promise<string>;
  get(tenantId: string, storageKey: string): Promise<Buffer>;
}

const tenantPrefix = (tenantId: string) => `tenants/${tenantId}/`;
function assertPrefix(tenantId: string, storageKey: string) {
  if (!storageKey.startsWith(tenantPrefix(tenantId)) || storageKey.includes('..')) {
    throw new PlatformError('FORBIDDEN', 'object key outside tenant prefix');
  }
}

export class MemoryObjectStore implements ObjectStore {
  readonly objects = new Map<string, Buffer>();
  async put(tenantId: string, key: string, body: Buffer) {
    const k = tenantPrefix(tenantId) + key;
    this.objects.set(k, body);
    return k;
  }
  async get(tenantId: string, storageKey: string) {
    assertPrefix(tenantId, storageKey);
    const b = this.objects.get(storageKey);
    if (!b) throw new PlatformError('NOT_FOUND', 'object not found');
    return b;
  }
}

export class LocalFsObjectStore implements ObjectStore {
  constructor(private readonly root: string) {}
  async put(tenantId: string, key: string, body: Buffer) {
    const k = tenantPrefix(tenantId) + key;
    const p = path.join(this.root, k);
    await mkdir(path.dirname(p), { recursive: true });
    await writeFile(p, body);
    return k;
  }
  async get(tenantId: string, storageKey: string) {
    assertPrefix(tenantId, storageKey);
    return readFile(path.join(this.root, storageKey));
  }
}

/** S3: one bucket, tenant prefix, SSE-KMS; IAM policy limits each tenant-scoped session to its prefix (ABAC). */
export class S3ObjectStore implements ObjectStore {
  constructor(
    private readonly bucket: string,
    private readonly kmsKeyId?: string,
    private readonly client = new S3Client({}),
  ) {}
  async put(tenantId: string, key: string, body: Buffer, contentType: string) {
    const k = tenantPrefix(tenantId) + key;
    await this.client.send(
      new PutObjectCommand({
        Bucket: this.bucket,
        Key: k,
        Body: body,
        ContentType: contentType,
        ServerSideEncryption: 'aws:kms',
        SSEKMSKeyId: this.kmsKeyId,
        Tagging: `TenantId=${tenantId}`,
      }),
    );
    return k;
  }
  async get(tenantId: string, storageKey: string) {
    assertPrefix(tenantId, storageKey);
    const res = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: storageKey }));
    return Buffer.from(await res.Body!.transformToByteArray());
  }
}

/** Deterministic UUID from a string (used to make document ids idempotent per node execution). */
export function uuidFrom(s: string): string {
  const h = createHash('sha256').update(s).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
