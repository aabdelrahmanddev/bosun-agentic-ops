import {
  type Membership,
  MembershipSchema,
  PlatformError,
  type Tenant,
  TenantIdSchema,
  TenantSchema,
  type UserId,
  UserIdSchema,
} from '@bosun/contracts';
import { errors, type JWTVerifyGetKey, jwtVerify } from 'jose';
import { z } from 'zod';
import { type Db, intColumn, isoColumn, textArray } from '../db/db.ts';

/**
 * Authentication: the ACCESS token of Amazon Cognito, verified with `jose` against the user pool's keys, pinned to
 * RS256, with issuer, expiry, `token_use` and `client_id` checked. The access token is the credential meant for a
 * resource server: Cognito's revocation (GlobalSignOut, RevokeToken) applies to it, and it carries no e-mail or
 * other personal data into request handling, unlike the ID token, which is an assertion for the client. The
 * tenant is then taken from the user's membership in the registry, reloaded on every request; nothing the client
 * sends names a tenant.
 */

export interface TokenVerifier {
  verify(token: string): Promise<{ sub: UserId }>;
}

export interface JoseVerifierOptions {
  readonly issuer: string;
  /** The app client of the web app: the only client whose access tokens are accepted (`OIDC_AUDIENCE`). */
  readonly clientId: string;
  /** The user pool's key set: remote in production, local in tests. */
  readonly keys: JWTVerifyGetKey;
  readonly clockToleranceSeconds?: number;
}

const ClaimsSchema = z.object({
  sub: z.string().min(1),
  token_use: z.literal('access'),
  client_id: z.string().min(1),
});

export function joseVerifier(options: JoseVerifierOptions): TokenVerifier {
  return {
    async verify(token) {
      try {
        // No `audience`: Cognito access tokens carry `client_id` instead of `aud`; it is checked below.
        const { payload } = await jwtVerify(token, options.keys, {
          issuer: options.issuer,
          algorithms: ['RS256'],
          clockTolerance: options.clockToleranceSeconds ?? 30,
          requiredClaims: ['sub', 'exp', 'iat'],
        });
        const claims = ClaimsSchema.safeParse(payload);
        if (!claims.success) throw new PlatformError('unauthenticated', 'The token is not an access token.');
        if (claims.data.client_id !== options.clientId) {
          throw new PlatformError('unauthenticated', 'The token was issued to another client.');
        }
        return { sub: UserIdSchema.parse(claims.data.sub) };
      } catch (error) {
        if (error instanceof PlatformError) throw error;
        if (error instanceof errors.JOSEError) {
          throw new PlatformError('unauthenticated', 'The token could not be verified.', { cause: error });
        }
        // The key set could not be fetched: no identity can be established, so the request is refused.
        throw new PlatformError('unauthenticated', 'The token could not be verified.', { cause: error });
      }
    },
  };
}

export interface AuthContext {
  readonly userId: UserId;
  readonly tenant: Tenant;
  readonly membership: Membership;
}

const MembershipRow = z.object({
  tenant_id: z.string(),
  user_id: z.string(),
  email: z.string(),
  display_name: z.string(),
  roles: textArray,
  attributes: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
  persona: z.string().nullable(),
  tenant_name: z.string(),
  tenant_status: z.string(),
  pack_name: z.string(),
  pack_version: intColumn,
  tenant_created_at: isoColumn,
});

/** Reads the bearer token from the Authorization header. */
export function bearerToken(header: string | undefined): string {
  const match = header === undefined ? null : /^Bearer ([A-Za-z0-9._~+/=-]+)$/.exec(header);
  if (match?.[1] === undefined) throw new PlatformError('unauthenticated', 'A bearer token is required.');
  return match[1];
}

export async function authenticate(
  verifier: TokenVerifier,
  db: Db,
  authorization: string | undefined,
): Promise<AuthContext> {
  const { sub } = await verifier.verify(bearerToken(authorization));
  // System access: at sign-in no tenant is known yet; the membership is what tells us which one it is.
  const rows = await db.system((sql) =>
    sql.many(
      MembershipRow,
      `SELECT m.tenant_id, m.user_id, m.email, m.display_name, m.roles, m.attributes, m.persona,
              t.name AS tenant_name, t.status AS tenant_status, t.pack_name, t.pack_version,
              t.created_at AS tenant_created_at
         FROM memberships m JOIN tenants t ON t.tenant_id = m.tenant_id
        WHERE m.user_id = $1`,
      [sub],
    ),
  );
  const [row, ...others] = rows;
  if (row === undefined) throw new PlatformError('forbidden', 'You are not a member of any tenant.');
  // Phase A gives each person one tenant. Choosing among several would need a selector the client cannot forge.
  if (others.length > 0)
    throw new PlatformError('forbidden', 'This account belongs to more than one tenant.');
  const tenant = TenantSchema.parse({
    tenantId: TenantIdSchema.parse(row.tenant_id),
    name: row.tenant_name,
    status: row.tenant_status,
    pack: { name: row.pack_name, version: row.pack_version },
    createdAt: row.tenant_created_at,
  });
  const membership = MembershipSchema.parse({
    tenantId: row.tenant_id,
    userId: row.user_id,
    email: row.email,
    displayName: row.display_name,
    roles: row.roles,
    attributes: row.attributes,
    ...(row.persona === null ? {} : { persona: row.persona }),
  });
  if (tenant.status === 'suspended') throw new PlatformError('forbidden', 'This tenant is suspended.');
  return { userId: sub, tenant, membership };
}
