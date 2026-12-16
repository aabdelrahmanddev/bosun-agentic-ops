import {
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import {
  type Environment,
  payloadObjectPrefix,
  recordedCallAnswerKey,
  recordedCallKey,
  type TenantId,
} from '@bosun/contracts';
import { sha256Hex } from '@bosun/core';
import type { ObjectAccess } from '../ports.ts';

/**
 * Tool results, decision records and recorded calls in the data bucket, under the run's payload prefix of this
 * tenant environment (`<tenant>/<environment>/payloads/<run>/`), which is all the tenant session may write.
 *
 * Writes are create-only (`If-None-Match: *`), so a retried interceptor cannot replace what an earlier
 * invocation stored, and the bucket's Object Lock keeps it. A result's key is the SHA-256 of its bytes: the
 * ledger entry that points at it therefore also carries its hash, and a replay checks the bytes against it.
 */

const CALL_TIMEOUT_MS = 2500;

function isPreconditionFailed(error: unknown): boolean {
  return error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412;
}

export interface S3ObjectsOptions {
  readonly client: S3Client;
  readonly bucket: string;
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly signal: AbortSignal;
  readonly callTimeoutMs?: number;
}

export function s3Objects(options: S3ObjectsOptions): ObjectAccess {
  const { client, bucket: Bucket } = options;
  const opts = (): { abortSignal: AbortSignal } => ({
    abortSignal: AbortSignal.any([
      options.signal,
      AbortSignal.timeout(options.callTimeoutMs ?? CALL_TIMEOUT_MS),
    ]),
  });

  const putOnce = async (Key: string, Body: string): Promise<void> => {
    try {
      await client.send(
        new PutObjectCommand({
          Bucket,
          Key,
          Body,
          ContentType: 'application/json',
          IfNoneMatch: '*',
          // Object Lock (the bucket's default retention) requires a checksum on every upload.
          ChecksumAlgorithm: 'SHA256',
        }),
        opts(),
      );
    } catch (error) {
      // The object is already there: an earlier invocation stored the same thing.
      if (isPreconditionFailed(error)) return;
      throw error;
    }
  };

  return {
    async putResult(runId, body) {
      const key = `${payloadObjectPrefix(options.tenantId, options.environment, runId)}results/${sha256Hex(body)}.json`;
      await putOnce(key, body);
      return key;
    },

    async getResult(ref) {
      try {
        const output = await client.send(new GetObjectCommand({ Bucket, Key: ref }), opts());
        return output.Body === undefined ? undefined : await output.Body.transformToString('utf-8');
      } catch (error) {
        if (error instanceof NoSuchKey) return undefined;
        throw error;
      }
    },

    async putDecision(record) {
      const key = `${payloadObjectPrefix(record.tenantId, record.environment, record.runId)}decisions/${record.decisionId}.json`;
      await putOnce(key, JSON.stringify(record));
    },

    async putCall(record) {
      if (record.tenantId !== options.tenantId || record.environment !== options.environment) {
        throw new Error('A call record of another tenant environment cannot be written here.');
      }
      await putOnce(
        recordedCallKey(options.tenantId, options.environment, record.runId, record.requestTag),
        JSON.stringify(record),
      );
    },

    async putCallAnswer(record) {
      await putOnce(
        recordedCallAnswerKey(options.tenantId, options.environment, record.runId, record.requestTag),
        JSON.stringify(record),
      );
    },
  };
}
