import { type Lane, laneClientSecretName, laneOAuthScope, type StageName } from '@bosun/contracts';
import { z } from 'zod';
import type { LaneTokens, TenantScope } from '../ports.ts';

/**
 * Bearer tokens of the tenant environment's lane clients, by the OAuth client-credentials grant against the
 * tenant's lane user pool (the `lane-token-endpoint` parameter the tenant stack writes). The client's id and
 * secret are read with the tenant's session from `laneClientSecretName`, so the executor holds no credential
 * of its own for any tenant. A token is reused until a minute before it expires.
 */

const ClientSecretSchema = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) });
const TokenSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
  token_type: z.string(),
});

const TOKEN_TIMEOUT_MS = 5000;
const REFRESH_MARGIN_MS = 60_000;

export type Fetch = (input: string, init: RequestInit) => Promise<Response>;

export function cognitoLaneTokens(options: {
  readonly stage: StageName;
  readonly fetch?: Fetch;
  readonly now?: () => number;
}): LaneTokens {
  const fetchToken = options.fetch ?? ((input: string, init: RequestInit) => fetch(input, init));
  const now = options.now ?? (() => Date.now());
  const cache = new Map<string, { token: string; until: number }>();
  return {
    async tokenFor(scope: TenantScope, lane: Lane, signal: AbortSignal) {
      const key = `${scope.tenantId}/${scope.environment}/${lane}`;
      const cached = cache.get(key);
      if (cached !== undefined && cached.until > now()) return cached.token;
      const [endpoint, secret] = await Promise.all([
        scope.parameters.get('lane-token-endpoint'),
        scope.secrets.getSecret(laneClientSecretName(options.stage, scope.tenantId, scope.environment, lane)),
      ]);
      const client = ClientSecretSchema.parse(JSON.parse(secret));
      const basic = Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64');
      const response = await fetchToken(endpoint, {
        method: 'POST',
        headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          grant_type: 'client_credentials',
          scope: laneOAuthScope(lane),
        }).toString(),
        signal: AbortSignal.any([signal, AbortSignal.timeout(TOKEN_TIMEOUT_MS)]),
      });
      // The body of a refusal is not read: it can echo the request, which carried the secret.
      if (!response.ok) throw new Error(`The lane token endpoint answered ${response.status}.`);
      const token = TokenSchema.parse(await response.json());
      cache.set(key, {
        token: token.access_token,
        until: now() + token.expires_in * 1000 - REFRESH_MARGIN_MS,
      });
      return token.access_token;
    },
  };
}
