import {
  type Environment,
  EnvironmentSchema,
  type JsonObject,
  PlatformError,
  type TenantId,
} from '@bosun/contracts';
import { z } from 'zod';
import type { Sql } from '../db/db.ts';

/** An id that does not exist, or that belongs to another tenant: the same answer, so ids reveal nothing. */
export function notFound(what: string): PlatformError {
  return new PlatformError('not_found', `${what} was not found.`);
}

export function conflict(message: string, details?: JsonObject): PlatformError {
  return new PlatformError('conflict', message, details === undefined ? {} : { details });
}

export function invalid(message: string, details?: JsonObject): PlatformError {
  return new PlatformError('validation', message, details === undefined ? {} : { details });
}

/** A queue message body as JSON, or undefined when it is not JSON (the message is then malformed, not an error). */
export function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** The environments the tenant has, test first. */
export async function environmentsOf(sql: Sql): Promise<Environment[]> {
  const rows = await sql.many(
    z.object({ environment: EnvironmentSchema }),
    `SELECT environment FROM tenant_environments ORDER BY CASE environment WHEN 'test' THEN 0 ELSE 1 END`,
  );
  return rows.map((row) => row.environment);
}

export async function requireEnvironment(sql: Sql, environment: Environment): Promise<void> {
  if (!(await environmentsOf(sql)).includes(environment)) throw notFound(`Environment ${environment}`);
}

/** Display names of members, for the ids a screen shows. Ids of other tenants are invisible here. */
export async function displayNames(sql: Sql, userIds: readonly string[]): Promise<Map<string, string>> {
  if (userIds.length === 0) return new Map();
  const rows = await sql.many(
    z.object({ user_id: z.string(), display_name: z.string() }),
    'SELECT user_id, display_name FROM memberships WHERE user_id = ANY($1::text[])',
    [[...new Set(userIds)]],
  );
  return new Map(rows.map((row) => [row.user_id, row.display_name]));
}

/** Opaque keyset cursors: the sort value and the id of the last row of a page. */
export function encodeCursor(at: string, id: string): string {
  return Buffer.from(JSON.stringify([at, id]), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | undefined): { at: string; id: string } | undefined {
  if (cursor === undefined) return undefined;
  try {
    const parsed = z
      .tuple([z.iso.datetime(), z.string().min(1)])
      .parse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')));
    return { at: parsed[0], id: parsed[1] };
  } catch {
    throw invalid('The cursor is not one this API issued.');
  }
}

export type { TenantId };
