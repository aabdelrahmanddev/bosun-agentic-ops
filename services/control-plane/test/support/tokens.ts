import { createLocalJWKSet, exportJWK, generateKeyPair, type JWK, type JWTVerifyGetKey, SignJWT } from 'jose';

export const ISSUER = 'https://cognito-idp.eu-central-1.amazonaws.com/eu-central-1_TEST';
/** The web app's client id (`OIDC_AUDIENCE`). */
export const CLIENT_ID = 'web-client-id';

export interface TokenOverrides {
  readonly iss?: string;
  readonly clientId?: string;
  readonly expiresIn?: string | number;
  readonly key?: 'other';
  /** An ID token of the same pool and client (`token_use: id`, `aud`), which the API must refuse. */
  readonly kind?: 'id';
}

export interface TokenKit {
  readonly keys: JWTVerifyGetKey;
  /** A valid Cognito access token for the subject, with claims overridable per test. */
  token(sub: string, overrides?: TokenOverrides): Promise<string>;
}

export async function tokenKit(): Promise<TokenKit> {
  const pair = await generateKeyPair('RS256');
  const other = await generateKeyPair('RS256');
  const jwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: 'test', alg: 'RS256', use: 'sig' };
  return {
    keys: createLocalJWKSet({ keys: [jwk] }),
    async token(sub, overrides = {}) {
      const clientId = overrides.clientId ?? CLIENT_ID;
      const claims =
        overrides.kind === 'id'
          ? { token_use: 'id', email: 'someone@example.com' }
          : { token_use: 'access', client_id: clientId, scope: 'openid profile' };
      const jwt = new SignJWT(claims)
        .setProtectedHeader({ alg: 'RS256', kid: 'test' })
        .setSubject(sub)
        .setIssuer(overrides.iss ?? ISSUER)
        .setIssuedAt(Math.floor(Date.now() / 1000) - 60)
        .setExpirationTime(overrides.expiresIn ?? '1h');
      if (overrides.kind === 'id') jwt.setAudience(clientId);
      return jwt.sign(overrides.key === 'other' ? other.privateKey : pair.privateKey);
    },
  };
}
