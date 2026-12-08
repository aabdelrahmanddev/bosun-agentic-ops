import { SignJWT, createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { PlatformError, isUuid, type UserPrincipal } from '@platform/core';
import type { Platform } from '../platform';

/**
 * Authentication. Two modes:
 *  - dev:  the API issues its own short-lived HS256 tokens after a passwordless "dev login" (local demo only;
 *          refused when NODE_ENV=production);
 *  - oidc: tokens from the corporate IdP / Amazon Cognito are verified against the issuer's JWKS; the email claim
 *          maps to a platform user, and the organization is chosen with the x-tenant-id header.
 * In both modes the tenant id is only a selector: membership and role are re-loaded from the database on every
 * request, so a revoked membership takes effect immediately (no stale role claims in tokens).
 */
export class AuthService {
  private readonly key: Uint8Array;
  private jwks?: JWTVerifyGetKey;

  constructor(private readonly p: Platform) {
    this.key = new TextEncoder().encode(p.config.jwtSecret);
  }

  async issue(userId: string, tenantId: string): Promise<string> {
    return new SignJWT({ tid: tenantId })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(userId)
      .setIssuer('agentic-platform')
      .setAudience('agentic-platform-api')
      .setIssuedAt(Math.floor(this.p.clock.now().getTime() / 1000))
      .setExpirationTime(Math.floor(this.p.clock.now().getTime() / 1000) + 12 * 3600)
      .sign(this.key);
  }

  async authenticate(authorization: string | undefined, tenantHeader?: string): Promise<UserPrincipal> {
    const token = authorization?.startsWith('Bearer ') ? authorization.slice(7) : undefined;
    if (!token) throw new PlatformError('UNAUTHENTICATED', 'missing bearer token');
    if (this.p.config.authMode === 'oidc') return this.authenticateOidc(token, tenantHeader);
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.key, {
        issuer: 'agentic-platform',
        audience: 'agentic-platform-api',
        algorithms: ['HS256'],
        currentDate: this.p.clock.now(),
      }));
    } catch (e) {
      throw new PlatformError('UNAUTHENTICATED', `invalid token: ${(e as Error).message}`);
    }
    const userId = payload.sub;
    const tenantId = tenantHeader ?? (payload.tid as string | undefined);
    if (!isUuid(userId) || !isUuid(tenantId)) throw new PlatformError('UNAUTHENTICATED', 'token has no valid subject or tenant');
    return this.p.tenants.loadPrincipal(userId, tenantId);
  }

  private async authenticateOidc(token: string, tenantHeader?: string): Promise<UserPrincipal> {
    const cfg = this.p.config.oidc;
    if (!cfg) throw new PlatformError('NOT_CONFIGURED', 'OIDC_ISSUER is not configured');
    // Cognito publishes keys at <issuer>/.well-known/jwks.json; other IdPs set OIDC_JWKS_URL (jwks_uri from discovery).
    this.jwks ??= createRemoteJWKSet(new URL(cfg.jwksUrl ?? `${cfg.issuer.replace(/\/$/, '')}/.well-known/jwks.json`));
    let payload;
    try {
      ({ payload } = await jwtVerify(token, this.jwks, { issuer: cfg.issuer, audience: cfg.audience, algorithms: ['RS256', 'PS256', 'ES256'] }));
    } catch (e) {
      throw new PlatformError('UNAUTHENTICATED', `invalid token: ${(e as Error).message}`);
    }
    // The email claim is the join key to platform users, so it must be verified by the IdP (self-service sign-up
    // must not be able to claim someone else's address). Cognito access tokens carry no email: ID tokens only.
    if (payload.email_verified !== true && payload.email_verified !== 'true') throw new PlatformError('UNAUTHENTICATED', 'email not verified by the identity provider');
    if (payload.token_use !== undefined && payload.token_use !== 'id') throw new PlatformError('UNAUTHENTICATED', 'an ID token is required');
    const email = String(payload.email ?? '').toLowerCase();
    const user = email ? await this.p.tenants.userByEmail(email) : undefined;
    if (!user) throw new PlatformError('FORBIDDEN', 'no platform user for this identity');
    let tenantId = tenantHeader;
    if (!tenantId) {
      const orgs = await this.p.tenants.organizationsFor(user.id);
      // No organization selected yet: default to the first membership; the client switches with x-tenant-id.
      if (!orgs.length) throw new PlatformError('FORBIDDEN', 'user has no active membership');
      tenantId = orgs[0].id as string;
    }
    if (!isUuid(tenantId)) throw new PlatformError('BAD_REQUEST', 'invalid x-tenant-id');
    return this.p.tenants.loadPrincipal(user.id, tenantId);
  }

  /** Dev-mode login: no password, demo only. */
  async devLogin(email: string, tenantId?: string) {
    if (this.p.config.authMode !== 'dev') throw new PlatformError('FORBIDDEN', 'dev login is disabled');
    const user = await this.p.tenants.userByEmail(email);
    if (!user) throw new PlatformError('UNAUTHENTICATED', 'unknown user');
    const orgs = await this.p.tenants.organizationsFor(user.id);
    if (!orgs.length) throw new PlatformError('FORBIDDEN', 'user has no active membership');
    const chosen = tenantId ? orgs.find((o) => o.id === tenantId) : orgs[0];
    if (!chosen) throw new PlatformError('FORBIDDEN', 'not a member of that organization');
    return { token: await this.issue(user.id, chosen.id as string), userId: user.id as string, tenantId: chosen.id as string, organizations: orgs };
  }

  async switchTenant(principal: UserPrincipal, tenantId: string) {
    if (!isUuid(tenantId)) throw new PlatformError('BAD_REQUEST', 'invalid tenant id');
    await this.p.tenants.loadPrincipal(principal.userId, tenantId); // throws if not a member
    // OIDC: the IdP token stays the credential and the client selects the organization with x-tenant-id.
    if (this.p.config.authMode === 'oidc') return { token: null, tenantId };
    return { token: await this.issue(principal.userId, tenantId), tenantId };
  }
}
