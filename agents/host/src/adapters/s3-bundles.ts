import { GetObjectCommand, type S3Client } from '@aws-sdk/client-s3';
import { PlatformError } from '@bosun/contracts';
import type { BundleObjectSource } from '../bundle-store.ts';

/** A compiled bundle is a few hundred kilobytes; a much larger object is not a bundle this host will parse. */
const MAX_BUNDLE_BYTES = 20 * 1024 * 1024;
const READ_TIMEOUT_MS = 10_000;

/**
 * Reads bundle objects from the data bucket. The execution role may read `<tenant>/bundles/*` only, so a key
 * of another tenant fails at IAM whatever the code asks for. The S3 client's own retries (standard mode)
 * cover throttling and server errors of this read.
 */
export function createS3BundleSource(client: S3Client, bucket: string): BundleObjectSource {
  return async (key, signal) => {
    const response = await client.send(new GetObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: AbortSignal.any([signal, AbortSignal.timeout(READ_TIMEOUT_MS)]),
    });
    if (response.ContentLength !== undefined && response.ContentLength > MAX_BUNDLE_BYTES) {
      throw new PlatformError('internal', 'The release bundle object is too large.');
    }
    if (response.Body === undefined)
      throw new PlatformError('internal', 'The release bundle object is empty.');
    return response.Body.transformToString('utf-8');
  };
}
