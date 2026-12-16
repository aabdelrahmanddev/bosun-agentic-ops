import { type ConnectionAuth, ConnectionSchema, type ConnectionType } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { accessOf } from '../src/stages/1-connect.ts';

/** What stage 1 prints about how the platform reaches each of Hanse's systems. */

function connection(type: ConnectionType, auth: ConnectionAuth, hasCredential: boolean) {
  return ConnectionSchema.parse({
    connectionId: 'con_01J00000000000000000000001',
    tenantId: 'hanse',
    environment: 'test',
    type,
    displayName: type,
    auth,
    hasCredential,
    status: 'connected',
    tools: [],
    createdAt: '2026-12-14T09:00:00.000Z',
  });
}

describe('how stage 1 says the platform reaches a system', () => {
  it('says a source reached with the platform’s own role has no credential, whatever its flag says', () => {
    for (const type of ['document_source', 'structured_source'] as const) {
      for (const hasCredential of [false, true]) {
        expect(accessOf(connection(type, 'aws_iam', hasCredential)), `${type} ${hasCredential}`).toBe(
          "reached with the platform's own role, no credential",
        );
      }
    }
  });

  it('says whether the vault holds the credential of a tool target', () => {
    expect(accessOf(connection('tool_target', 'oauth_client_credentials', true))).toBe(
      'credential held by the vault',
    );
    expect(accessOf(connection('tool_target', 'oauth_consent', false))).toBe('no credential');
  });
});
