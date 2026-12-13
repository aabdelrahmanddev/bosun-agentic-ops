import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import {
  DeleteObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  type S3Client,
} from '@aws-sdk/client-s3';
import { contextDocumentPrefix, type Environment, type TenantId } from '@bosun/contracts';
import { z } from 'zod';
import { errorName } from '../../../scripts/lib/common.ts';
import { within } from './aws.ts';

/**
 * A tenant's context documents in the pool account's data bucket, under the prefix the contracts name for a
 * tenant environment (`<tenant>/<env>/context/documents/`). What `sources.json` says about each file decides
 * what happens to it: `seed` files are placed by `demo seed`, the `live-upload` file is placed in stage 1 in
 * front of the audience, and a `withheld` file is never placed (design §6.7: above the tenant's base
 * sensitivity, so it stays out of the context graph).
 *
 * The data bucket also holds the audit records under Object Lock. Every write and delete here is checked to
 * stay inside the context document prefix, so a mistake in a key cannot reach anything else.
 */

const CALL_MS = 30_000;

const PlacementSchema = z.enum(['seed', 'live-upload', 'withheld']);
export type Placement = z.infer<typeof PlacementSchema>;

const SourceFileSchema = z.object({
  path: z.string().regex(/^[a-z0-9][a-z0-9.-]*\.md$/),
  documentId: z.string().min(1),
  title: z.string().min(1),
  sensitivity: z.string(),
  placement: PlacementSchema,
});
export type SourceFile = z.infer<typeof SourceFileSchema>;

const SourcesSchema = z.object({
  tenant: z.string(),
  documentSource: z.object({ id: z.string(), localPath: z.string(), files: z.array(SourceFileSchema) }),
});

export interface TenantDocuments {
  /** The folder the files are read from. */
  readonly directory: URL;
  readonly sourceId: string;
  readonly files: readonly SourceFile[];
}

const CONTEXT_ROOT = new URL('../../../context/tenants/', import.meta.url);

/** Reads a tenant's `sources.json`. */
export async function loadTenantDocuments(tenant: TenantId): Promise<TenantDocuments> {
  const base = new URL(`${tenant}/`, CONTEXT_ROOT);
  const sources = SourcesSchema.parse(JSON.parse(await readFile(new URL('sources.json', base), 'utf8')));
  if (sources.tenant !== tenant)
    throw new Error(`sources.json of ${tenant} names the tenant ${sources.tenant}.`);
  return {
    directory: new URL(`${sources.documentSource.localPath.replace(/\/?$/, '/')}`, base),
    sourceId: sources.documentSource.id,
    files: sources.documentSource.files,
  };
}

export function filesPlaced(documents: TenantDocuments, placement: Placement): SourceFile[] {
  return documents.files.filter((file) => file.placement === placement);
}

/** The one file uploaded live in stage 1. */
export function liveUploadFile(documents: TenantDocuments): SourceFile {
  const [file, ...others] = filesPlaced(documents, 'live-upload');
  if (file === undefined || others.length > 0) {
    throw new Error('sources.json must name exactly one live-upload document for the demo.');
  }
  return file;
}

/** The object key of a file; refuses anything that would leave the context document prefix. */
export function documentKey(tenant: TenantId, environment: Environment, file: SourceFile): string {
  const prefix = contextDocumentPrefix(tenant, environment);
  const key = `${prefix}${file.path}`;
  assertDocumentKey(key, prefix);
  return key;
}

/** Guards the audit records: a key the demo writes or deletes is a plain file name under the documents prefix. */
export function assertDocumentKey(key: string, prefix: string): void {
  const name = key.startsWith(prefix) ? key.slice(prefix.length) : '';
  if (name === '' || name.includes('/') || name.includes('..') || !prefix.endsWith('/context/documents/')) {
    throw new Error(
      `Refusing to touch ${key}: only files directly under a context documents prefix are demo data.`,
    );
  }
}

export interface UploadResult {
  readonly key: string;
  readonly status: 'uploaded' | 'unchanged';
  readonly bytes: number;
}

/**
 * Uploads one file, unless an object with the same content is already there (compared by a SHA-256 kept in
 * the object's metadata), so `demo seed` can run any number of times without adding versions under Object Lock.
 * Stage 1 passes `force` so the audience sees a real upload every time.
 */
export async function uploadDocument(
  s3: S3Client,
  bucket: string,
  key: string,
  documents: TenantDocuments,
  file: SourceFile,
  options: { readonly force?: boolean } = {},
): Promise<UploadResult> {
  const body = await readFile(new URL(file.path, documents.directory));
  const sha256 = createHash('sha256').update(body).digest('hex');
  if (options.force !== true) {
    const existing = await headObject(s3, bucket, key);
    if (existing?.sha256 === sha256) return { key, status: 'unchanged', bytes: body.length };
  }
  await s3.send(
    new PutObjectCommand({
      Bucket: bucket,
      Key: key,
      Body: body,
      ContentType: 'text/markdown; charset=utf-8',
      // Object Lock buckets refuse a write without an integrity checksum.
      ChecksumAlgorithm: 'SHA256',
      Metadata: { sha256, 'document-id': file.documentId },
    }),
    { abortSignal: within(CALL_MS) },
  );
  return { key, status: 'uploaded', bytes: body.length };
}

async function headObject(
  s3: S3Client,
  bucket: string,
  key: string,
): Promise<{ sha256?: string } | undefined> {
  try {
    const head = await s3.send(new HeadObjectCommand({ Bucket: bucket, Key: key }), {
      abortSignal: within(CALL_MS),
    });
    const sha256 = head.Metadata?.sha256;
    return sha256 === undefined ? {} : { sha256 };
  } catch (error) {
    if (['NotFound', 'NoSuchKey'].includes(errorName(error))) return undefined;
    throw error;
  }
}

/** The number of current objects under the prefix (delete markers excluded, as S3 lists them). */
export async function countDocuments(s3: S3Client, bucket: string, prefix: string): Promise<number> {
  let count = 0;
  let token: string | undefined;
  do {
    const page = await s3.send(
      new ListObjectsV2Command({
        Bucket: bucket,
        Prefix: prefix,
        ...(token === undefined ? {} : { ContinuationToken: token }),
      }),
      { abortSignal: within(CALL_MS) },
    );
    count += page.KeyCount ?? 0;
    token = page.IsTruncated === true ? page.NextContinuationToken : undefined;
  } while (token !== undefined);
  return count;
}

/**
 * Removes the live-uploaded file for the next rehearsal. Without a version id, S3 adds a delete marker; the
 * locked versions stay until their retention ends, as Object Lock requires. Returns whether the file was there.
 */
export async function removeDocument(
  s3: S3Client,
  bucket: string,
  key: string,
  prefix: string,
): Promise<boolean> {
  assertDocumentKey(key, prefix);
  const existing = await headObject(s3, bucket, key);
  if (existing === undefined) return false;
  await s3.send(new DeleteObjectCommand({ Bucket: bucket, Key: key }), { abortSignal: within(CALL_MS) });
  return true;
}
