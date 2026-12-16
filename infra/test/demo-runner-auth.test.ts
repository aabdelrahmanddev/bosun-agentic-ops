import { STAGES } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { placeholderStage, property, resourcesOfType } from './helpers.ts';

/**
 * The demo runner signs the demo users in with AdminInitiateAuth (ADMIN_USER_PASSWORD_AUTH) and answers the
 * TOTP challenge. These tests pin that the web client gains exactly that flow (plus token refresh, which
 * any explicit list carries), that no browser-callable password flow appears, and that MFA stays required.
 */
describe.each(STAGES)('Web client sign-in flows in %s', (stage) => {
  const json = placeholderStage(stage).json(`Bosun-${stage}-Cell`);
  const clients = resourcesOfType(json, 'AWS::Cognito::UserPoolClient');
  const webClient = clients.find(([, client]) => client.Properties?.ClientName === `bosun-${stage}-web`)?.[1];

  it('allows the admin password flow and token refresh, and no other flow', () => {
    expect(clients).toHaveLength(1);
    const flows = property<string[]>(webClient, 'ExplicitAuthFlows');
    expect([...flows].sort()).toEqual(['ALLOW_ADMIN_USER_PASSWORD_AUTH', 'ALLOW_REFRESH_TOKEN_AUTH']);
  });

  it('keeps the browser on the authorization code flow only', () => {
    expect(property<string[]>(webClient, 'AllowedOAuthFlows')).toEqual(['code']);
    expect(property<boolean>(webClient, 'GenerateSecret')).toBe(false);
  });

  it('still requires a TOTP second factor for every user', () => {
    const [[, pool] = []] = resourcesOfType(json, 'AWS::Cognito::UserPool');
    expect(property<string>(pool, 'MfaConfiguration')).toBe('ON');
    expect(property<string[]>(pool, 'EnabledMfas')).toEqual(['SOFTWARE_TOKEN_MFA']);
  });
});
