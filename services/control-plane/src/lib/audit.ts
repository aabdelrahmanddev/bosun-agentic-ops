import type { JsonObject, TenantId } from '@bosun/contracts';
import type { Sql } from '../db/db.ts';
import { newId } from './ids.ts';

/**
 * The control plane's own audit log: what a person did through the API (decisions, selections, promotions,
 * confirmations). Append-only by grant and by trigger. The run's audit chain lives in the tenant's bucket.
 */
export async function recordAudit(
  sql: Sql,
  entry: {
    tenantId: TenantId;
    actor: string;
    action: string;
    subject: string;
    details?: JsonObject;
    at: Date;
  },
): Promise<void> {
  await sql.exec(
    'INSERT INTO audit_log (tenant_id, entry_id, at, actor, action, subject, details) VALUES ($1, $2, $3, $4, $5, $6, $7)',
    [
      entry.tenantId,
      newId('aud', entry.at),
      entry.at.toISOString(),
      entry.actor,
      entry.action,
      entry.subject,
      JSON.stringify(entry.details ?? {}),
    ],
  );
}
