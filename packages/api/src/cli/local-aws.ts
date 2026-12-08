/**
 * Helpers for the local AWS emulator profile (moto server, or LocalStack with an auth token).
 * The AWS SDK reads AWS_ENDPOINT_URL, so the same adapters that run in AWS talk to the emulator.
 *
 *   tsx src/cli/local-aws.ts init      create the S3 bucket (idempotent)
 *   tsx src/cli/local-aws.ts inspect   list what the platform stored: secret names + tags, object keys
 *   tsx src/cli/local-aws.ts check     round-trip a secret and an object through the real adapters
 *
 * Secret *values* are never printed: only names, tags and sizes.
 */
import { CreateBucketCommand, ListObjectsV2Command, S3Client } from '@aws-sdk/client-s3';
import { ListSecretsCommand, SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { AwsSecretsManagerStore, S3ObjectStore } from '../services/infra';

const bucket = process.env.S3_BUCKET ?? 'agentic-platform-local';
const prefix = process.env.SECRETS_PREFIX ?? 'agentic-platform';
const region = process.env.AWS_REGION ?? 'eu-central-1';

async function init() {
  const s3 = new S3Client({ forcePathStyle: true });
  try {
    await s3.send(new CreateBucketCommand({ Bucket: bucket, CreateBucketConfiguration: { LocationConstraint: region as never } }));
    console.log(`[local-aws] created bucket ${bucket}`);
  } catch (e: any) {
    if (e?.name === 'BucketAlreadyOwnedByYou' || e?.name === 'BucketAlreadyExists') console.log(`[local-aws] bucket ${bucket} exists`);
    else throw e;
  }
}

const short = (s: string) => s.replace(/([0-9a-f]{8})-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g, '$1…');

async function inspect() {
  const sm = new SecretsManagerClient({});
  const secrets = await sm.send(new ListSecretsCommand({ MaxResults: 100 }));
  const own = (secrets.SecretList ?? []).filter((s) => s.Name?.startsWith(`${prefix}/`));
  console.log(`\nAWS Secrets Manager (emulated): ${own.length} secrets under ${prefix}/tenants/…`);
  for (const s of own) {
    const tag = s.Tags?.find((t) => t.Key === 'TenantId')?.Value ?? '—';
    console.log(`  ${short(s.Name ?? '')}   [tag TenantId=${tag.slice(0, 8)}…]`);
  }
  const s3 = new S3Client({ forcePathStyle: true });
  const objects = await s3.send(new ListObjectsV2Command({ Bucket: bucket }));
  console.log(`\nAmazon S3 (emulated): bucket ${bucket}, ${objects.KeyCount ?? 0} objects`);
  for (const o of objects.Contents ?? []) console.log(`  ${short(o.Key ?? '')}   (${o.Size} bytes)`);
  console.log('');
}

async function check() {
  const t = '11111111-1111-4111-8111-111111111111';
  const other = '22222222-2222-4222-8222-222222222222';
  const secrets = new AwsSecretsManagerStore(prefix);
  const ref = await secrets.put(t, 'smoke', { token: 'not-a-real-token' });
  const back = await secrets.get(t, ref);
  console.log(`[check] secret round trip: ${back.token === 'not-a-real-token' ? 'ok' : 'MISMATCH'} (${ref.split(':secret:')[1] ?? ref})`);
  try {
    await secrets.get(other, ref);
    console.log('[check] cross-tenant secret read: NOT BLOCKED');
  } catch (e: any) {
    console.log(`[check] cross-tenant secret read blocked: ${e.code ?? e.name}`);
  }
  const s3 = new S3ObjectStore(bucket, undefined, new S3Client({ forcePathStyle: true }));
  const key = await s3.put(t, 'smoke/hello.txt', Buffer.from('hello'), 'text/plain');
  console.log(`[check] object round trip: ${(await s3.get(t, key)).toString() === 'hello' ? 'ok' : 'MISMATCH'} (${key})`);
  try {
    await s3.get(other, key);
    console.log('[check] cross-tenant object read: NOT BLOCKED');
  } catch (e: any) {
    console.log(`[check] cross-tenant object read blocked: ${e.code ?? e.name}`);
  }
}

const cmd = process.argv[2];
const run = cmd === 'init' ? init : cmd === 'inspect' ? inspect : cmd === 'check' ? check : undefined;
if (!run) {
  console.error('usage: local-aws.ts init | inspect | check');
  process.exit(2);
}
if (!process.env.AWS_ENDPOINT_URL) {
  console.error('[local-aws] AWS_ENDPOINT_URL is not set; refusing to touch a real AWS account');
  process.exit(2);
}
run().catch((e) => {
  console.error(`[local-aws] ${cmd} failed:`, e?.message ?? e);
  process.exit(1);
});
