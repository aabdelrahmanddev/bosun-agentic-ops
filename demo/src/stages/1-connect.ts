import { type Connection, contextDocumentPrefix, isPlatformError } from '@bosun/contracts';
import { describeError } from '../../../scripts/lib/common.ts';
import {
  countDocuments,
  documentKey,
  liveUploadFile,
  loadTenantDocuments,
  uploadDocument,
} from '../lib/documents.ts';
import { audience, clip, fail, field, line, ok, section, warn } from '../lib/print.ts';
import { SCRIPT_ENVIRONMENT, SHIPMENT } from '../lib/script.ts';
import type { DemoContext, StageResult } from './context.ts';
import { pollUntil } from './helpers.ts';

/** The read tool the connection test calls: live booking data back through the gateway. */
const TEST_TOOL = 'tms___getShipment';
const SYNC_WAIT_MS = 3 * 60_000;
/** The tools the workflow's notification steps call; both targets are optional at deploy time (D-020). */
const NOTIFICATION_TOOLS = ['slack___postMessage', 'mail___sendEmail'] as const;

/** How the platform reaches the system. A source reached with an AWS role has no credential anywhere. */
export function accessOf(connection: Connection): string {
  if (connection.auth === 'aws_iam') return "reached with the platform's own role, no credential";
  return connection.hasCredential ? 'credential held by the vault' : 'no credential';
}

function describeConnection(connection: Connection): string {
  const parts = [
    connection.type,
    connection.status,
    accessOf(connection),
    `${connection.tools.length} tools`,
  ];
  if (connection.documentCount !== undefined) parts.push(`${connection.documentCount} documents`);
  if (connection.objectCount !== undefined) parts.push(`${connection.objectCount} objects`);
  if (connection.lastSyncAt !== undefined) parts.push(`last sync ${connection.lastSyncAt}`);
  return parts.join(', ');
}

export async function connectStage(context: DemoContext): Promise<StageResult> {
  const { signal } = context;
  const owner = context.as('hanse-owner');
  const notes: string[] = [];
  let degraded = false;

  section('Connections of Hanse, test environment');
  audience(
    'Anna opens Connections: the TMS through the gateway, Slack by consent, the document source. No secret is shown anywhere.',
  );
  const { connections } = await owner.call(
    'listConnections',
    { query: { environment: SCRIPT_ENVIRONMENT } },
    { signal },
  );
  for (const connection of connections) field(connection.displayName, describeConnection(connection));
  const { tools } = await owner.call('listTools', { query: { environment: SCRIPT_ENVIRONMENT } }, { signal });
  line(`The test gateway lists ${tools.length} tools: ${tools.map((tool) => tool.mcpName).join(', ')}`);
  notes.push(`${connections.length} connections, ${tools.length} tools on the test gateway`);
  // The workflow's two notification steps call these. Without them the platform refuses to compile the
  // workflow in stage 4 (unknown tool), so the presenter learns it here, before the audience sees anything fail.
  const missing = NOTIFICATION_TOOLS.filter((name) => !tools.some((tool) => tool.mcpName === name));
  if (missing.length > 0) {
    const text = `The test gateway has no ${missing.join(' or ')}. Store Hanse's Slack bot token and set mailFrom to a verified SES sender, then redeploy (docs/DEMO_RUNBOOK.md, prerequisites).`;
    fail(text);
    return { outcome: 'failed', notes: [...notes, text] };
  }

  section('Upload: Re-weigh fee policy v2');
  audience('Anna adds one new file to the document source: the re-weigh fee policy, version 2.');
  const documents = await loadTenantDocuments(context.tenant);
  const file = liveUploadFile(documents);
  const prefix = contextDocumentPrefix(context.tenant, SCRIPT_ENVIRONMENT);
  const bucket = context.environment.addresses.dataBucket;
  const before = await countDocuments(context.s3, bucket, prefix);
  const uploadedAt = new Date().toISOString();
  const upload = await uploadDocument(
    context.s3,
    bucket,
    documentKey(context.tenant, SCRIPT_ENVIRONMENT, file),
    documents,
    file,
    { force: true },
  );
  const after = await countDocuments(context.s3, bucket, prefix);
  field('Uploaded', `${file.documentId} (${file.title}), ${upload.bytes} bytes`);
  field('Object key', `s3://${bucket}/${upload.key}`);
  field('Objects under the prefix', `${before} before, ${after} after`);
  notes.push(`uploaded ${file.documentId}; ${after} objects under ${prefix}`);

  section('Test call through the gateway');
  audience(
    `Anna runs a test call, ${TEST_TOOL} ${SHIPMENT}: live booking data comes back through the gateway.`,
  );
  const tms = connections.find((connection) => connection.tools.some((tool) => tool === TEST_TOOL));
  if (tms === undefined) {
    warn(`No connection offers ${TEST_TOOL} in test.`);
    degraded = true;
  } else {
    try {
      const test = await owner.call(
        'testConnection',
        {
          params: { connectionId: tms.connectionId },
          body: { tool: TEST_TOOL, input: { reference: SHIPMENT } },
        },
        // A read through the gateway: repeating it changes nothing.
        { signal, idempotent: true, timeoutMs: 45_000 },
      );
      if (test.ok) {
        ok(`${TEST_TOOL} answered in ${test.latencyMs} ms`);
        if (test.result !== undefined) line(clip(JSON.stringify(test.result), 300));
      } else {
        fail(`${TEST_TOOL} failed: ${test.error?.code ?? 'error'}: ${test.error?.message ?? 'no message'}`);
        degraded = true;
      }
    } catch (error) {
      if (!isPlatformError(error)) throw error;
      fail(`The test call was refused: ${describeError(error)}`);
      degraded = true;
    }
  }

  section('Document source sync');
  audience('The document source picks up the new file; the counts move.');
  const documentSource = connections.find((connection) => connection.type === 'document_source');
  if (documentSource === undefined) {
    warn('Hanse has no document source connection in test.');
    degraded = true;
  } else {
    const synced = await pollUntil(
      async () => {
        const answer = await owner.call(
          'listConnections',
          { query: { environment: SCRIPT_ENVIRONMENT } },
          { signal },
        );
        return answer.connections.find(
          (connection) => connection.connectionId === documentSource.connectionId,
        );
      },
      (current) => current?.lastSyncAt !== undefined && current.lastSyncAt >= uploadedAt,
      { everyMs: 10_000, forMs: SYNC_WAIT_MS, signal },
    );
    if (synced.value !== undefined) field(synced.value.displayName, describeConnection(synced.value));
    if (synced.done) {
      ok('The source synced after the upload.');
    } else {
      warn(
        `No sync after the upload was reported within ${SYNC_WAIT_MS / 60_000} minutes. Ingestion lags are expected (§13.6); stage 2 drafts from the document itself.`,
      );
      notes.push('document sync not reported within the wait');
      degraded = true;
    }
  }

  return { outcome: degraded ? 'degraded' : 'passed', notes };
}
