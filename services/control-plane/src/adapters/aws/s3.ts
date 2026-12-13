import {
  GetObjectCommand,
  ListObjectsV2Command,
  NoSuchKey,
  PutObjectCommand,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import {
  bundleObjectKey,
  DeploymentRecordSchema,
  dataBucketName,
  deploymentRecordObjectKey,
  PlatformError,
  type TenantId,
} from '@bosun/contracts';
import type { ListedObject, StoredObject, TenantObjects } from '../../ports/aws.ts';
import type { PoolSessions } from './sessions.ts';
import type { PoolTarget } from './sfn.ts';

/**
 * The pool account's data and audit bucket (Object Lock). Bundles are written with the deployer role, run
 * payloads with a starter session and everything is read with a reader session; the two tenant sessions carry
 * the tenant as a session tag, which their policies turn into the only prefix they may touch. The adapter also
 * refuses a key outside the tenant's prefix before asking, so a bug here is a refusal, not a request.
 */
export class S3TenantObjects implements TenantObjects {
  readonly #target: PoolTarget;
  readonly #sessions: PoolSessions;
  readonly #bucket: string;
  readonly #deployer: S3Client;

  constructor(target: PoolTarget, sessions: PoolSessions) {
    this.#target = target;
    this.#sessions = sessions;
    this.#bucket = dataBucketName(target.stage, target.poolAccountId, target.region);
    this.#deployer = new S3Client({ region: target.region, credentials: sessions.provider('deployer') });
  }

  async putBundle(request: Parameters<TenantObjects['putBundle']>[0]): Promise<string> {
    const key = bundleObjectKey(request.tenantId, request.bundle.bundleHash);
    try {
      await this.#deployer.send(
        new PutObjectCommand({
          Bucket: this.#bucket,
          Key: key,
          Body: JSON.stringify(request.bundle),
          ContentType: 'application/json',
          // Content-addressed: an existing object under the hash is the same bundle and is kept as it is.
          IfNoneMatch: '*',
        }),
        request.signal === undefined ? {} : { abortSignal: request.signal },
      );
    } catch (error) {
      if (!(error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412)) throw error;
    }
    return key;
  }

  /**
   * Overwrites the record. The bucket is versioned under Object Lock, so every record written stays readable as
   * an earlier version for the audit retention period.
   */
  async putDeploymentRecord(request: Parameters<TenantObjects['putDeploymentRecord']>[0]): Promise<string> {
    const record = DeploymentRecordSchema.parse(request.record);
    const key = deploymentRecordObjectKey(record.tenantId, record.environment);
    await this.#deployer.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: key,
        Body: JSON.stringify(record),
        ContentType: 'application/json',
      }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
    return key;
  }

  async putPayload(request: Parameters<TenantObjects['putPayload']>[0]): Promise<void> {
    assertTenantKey(request.tenantId, request.key);
    const client = new S3Client({
      region: this.#target.region,
      credentials: this.#sessions.provider('starter', {
        tenantId: request.tenantId,
        environment: request.environment,
      }),
    });
    await client.send(
      new PutObjectCommand({
        Bucket: this.#bucket,
        Key: request.key,
        Body: request.body,
        ContentType: request.contentType,
      }),
      request.signal === undefined ? {} : { abortSignal: request.signal },
    );
  }

  async getObject(request: {
    tenantId: TenantId;
    key: string;
    signal?: AbortSignal;
  }): Promise<StoredObject | undefined> {
    assertTenantKey(request.tenantId, request.key);
    try {
      const output = await this.#reader(request.tenantId).send(
        new GetObjectCommand({ Bucket: this.#bucket, Key: request.key }),
        request.signal === undefined ? {} : { abortSignal: request.signal },
      );
      if (output.Body === undefined) return undefined;
      return {
        body: await output.Body.transformToByteArray(),
        contentType: output.ContentType ?? 'application/octet-stream',
        ...(output.ObjectLockRetainUntilDate === undefined
          ? {}
          : { retainUntil: output.ObjectLockRetainUntilDate.toISOString() }),
      };
    } catch (error) {
      if (error instanceof NoSuchKey) return undefined;
      throw error;
    }
  }

  async listKeys(request: { tenantId: TenantId; prefix: string; signal?: AbortSignal }): Promise<string[]> {
    return (await this.listObjects(request)).map((object) => object.key);
  }

  async listObjects(request: {
    tenantId: TenantId;
    prefix: string;
    signal?: AbortSignal;
  }): Promise<ListedObject[]> {
    assertTenantKey(request.tenantId, request.prefix);
    const client = this.#reader(request.tenantId);
    const objects: ListedObject[] = [];
    let token: string | undefined;
    do {
      const page = await client.send(
        new ListObjectsV2Command({
          Bucket: this.#bucket,
          Prefix: request.prefix,
          ...(token === undefined ? {} : { ContinuationToken: token }),
        }),
        request.signal === undefined ? {} : { abortSignal: request.signal },
      );
      for (const object of page.Contents ?? []) {
        if (object.Key === undefined || object.LastModified === undefined) continue;
        objects.push({ key: object.Key, lastModified: object.LastModified.toISOString() });
      }
      token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
    } while (token !== undefined);
    return objects.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
  }

  #reader(tenantId: TenantId): S3Client {
    return new S3Client({
      region: this.#target.region,
      credentials: this.#sessions.provider('reader', { tenantId }),
    });
  }
}

function assertTenantKey(tenantId: TenantId, key: string): void {
  if (!key.startsWith(`${tenantId}/`) || key.includes('..')) {
    throw new PlatformError('isolation_violation', 'An object key outside the tenant prefix was asked for.');
  }
}
