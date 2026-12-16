import { laneOAuthScope, PlatformError } from '@bosun/contracts';
import { type Clock, type Random, retryWithBackoff, type Sleep, withTimeout } from '@bosun/core';
import { z } from 'zod';

/**
 * The host's own `agent` lane token for the gateway (§9.1). It is not handed in by the executor: the host gets
 * it by OAuth client credentials from the tenant's lane user pool, with the client id and secret from the
 * Secrets Manager secret the deployer created for this environment's `agent` lane. The lane is what the
 * gateway's policies key on, so a token for any other lane cannot be obtained here.
 */

export type HttpFetch = (url: string, init: RequestInit) => Promise<Response>;

const LaneClientSecretSchema = z.object({ clientId: z.string().min(1), clientSecret: z.string().min(1) });
export type LaneClientCredentials = z.infer<typeof LaneClientSecretSchema>;

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.int().positive(),
  token_type: z.string().regex(/^bearer$/i),
});

export interface LaneTokenProvider {
  /**
   * A token that stays valid until at least `validUntilMs` (epoch milliseconds: the end of the session that will
   * carry it) plus `EXPIRY_MARGIN_SECONDS`. The gateway session fixes its headers when it opens, so the token
   * must outlive the whole session, not just the open. Throws `LaneTokenLifetimeError` when even a fresh token
   * would expire before then.
   */
  token(signal: AbortSignal, validUntilMs: number): Promise<string>;
}

/**
 * How long a token must stay valid past the end of its session: clock skew between the host and the gateway's
 * token check, and a call already in flight when the session ends. The session's own length is asked for
 * explicitly by the caller, so this margin does not have to cover it.
 */
export const EXPIRY_MARGIN_SECONDS = 60;
const CALL_TIMEOUT_MS = 5_000;

/**
 * A fresh lane token would expire before the session that needs it ends. This is a configuration fault (the lane
 * client's access token validity is shorter than the step), not an outage: a retry gets the same lifetime, so
 * the session is not started rather than started to break at its first call after expiry.
 */
export class LaneTokenLifetimeError extends PlatformError {
  readonly lifetimeSeconds: number;
  readonly neededSeconds: number;

  constructor(lifetimeSeconds: number, neededSeconds: number) {
    super(
      'internal',
      `A lane token is valid for ${lifetimeSeconds} s; this session needs ${neededSeconds} s.`,
      { details: { lifetimeSeconds, neededSeconds } },
    );
    this.name = 'LaneTokenLifetimeError';
    this.lifetimeSeconds = lifetimeSeconds;
    this.neededSeconds = neededSeconds;
  }
}

interface IssuedToken {
  readonly token: string;
  /** Epoch ms, measured from before the request was sent, so it is never later than the real expiry. */
  readonly expiresAt: number;
}

export interface LaneTokenDeps {
  readonly tokenEndpoint: string;
  /** Reads the secret; returns its JSON text. */
  readonly readSecret: (signal: AbortSignal) => Promise<string>;
  readonly fetch: HttpFetch;
  readonly clock: Clock;
  readonly sleep: Sleep;
  readonly random: Random;
}

export function createLaneTokenProvider(deps: LaneTokenDeps): LaneTokenProvider {
  let cached: IssuedToken | undefined;
  // One refresh at a time: concurrent invocations share the request instead of each asking for a token.
  let inflight: Promise<IssuedToken> | undefined;

  const credentials = async (signal: AbortSignal): Promise<LaneClientCredentials> => {
    const parsed = LaneClientSecretSchema.safeParse(safeJson(await deps.readSecret(signal)));
    if (!parsed.success) throw new PlatformError('internal', 'The lane client secret is not well-formed.');
    return parsed.data;
  };

  const fetchToken = async (signal: AbortSignal): Promise<IssuedToken> => {
    const client = await credentials(signal);
    // The token's expiry is counted from before the first request: the issuer's clock started it later than this.
    const requestedAt = deps.clock.now().getTime();
    const response = await retryWithBackoff(
      (_attempt, retrySignal) =>
        withTimeout(
          async (callSignal) => {
            const res = await deps.fetch(deps.tokenEndpoint, {
              method: 'POST',
              headers: {
                'content-type': 'application/x-www-form-urlencoded',
                authorization: `Basic ${Buffer.from(`${client.clientId}:${client.clientSecret}`).toString('base64')}`,
              },
              body: new URLSearchParams({
                grant_type: 'client_credentials',
                scope: laneOAuthScope('agent'),
              }).toString(),
              signal: callSignal,
            });
            if (!res.ok) {
              throw new PlatformError(
                res.status >= 500 || res.status === 429 ? 'upstream_timeout' : 'unauthenticated',
                `The lane token endpoint answered ${res.status}.`,
              );
            }
            return res.json();
          },
          {
            timeoutMs: CALL_TIMEOUT_MS,
            sleep: deps.sleep,
            what: 'The lane token request',
            ...(retrySignal === undefined ? {} : { signal: retrySignal }),
          },
        ),
      {
        maxAttempts: 3,
        baseDelayMs: 200,
        maxDelayMs: 2_000,
        // A client-credentials grant has no side effect, so any failure but a refusal may be retried.
        isRetryable: (error) => !(error instanceof PlatformError && error.code === 'unauthenticated'),
        sleep: deps.sleep,
        random: deps.random,
        clock: deps.clock,
        signal,
      },
    );
    const parsed = TokenResponseSchema.safeParse(response);
    if (!parsed.success) throw new PlatformError('internal', 'The lane token response is not well-formed.');
    cached = { token: parsed.data.access_token, expiresAt: requestedAt + parsed.data.expires_in * 1000 };
    return cached;
  };

  return {
    async token(signal, validUntilMs) {
      if (!Number.isFinite(validUntilMs)) {
        throw new PlatformError('internal', 'A lane token was asked for without a valid session end.');
      }
      const neededUntil = validUntilMs + EXPIRY_MARGIN_SECONDS * 1000;
      if (cached !== undefined && cached.expiresAt >= neededUntil) return cached.token;
      // The cached token would expire during the session (or there is none): a fresh one is asked for.
      inflight ??= fetchToken(signal).finally(() => {
        inflight = undefined;
      });
      const fresh = await inflight;
      if (fresh.expiresAt >= neededUntil) return fresh.token;
      const now = deps.clock.now().getTime();
      throw new LaneTokenLifetimeError(
        Math.floor((fresh.expiresAt - now) / 1000),
        Math.ceil((neededUntil - now) / 1000),
      );
    },
  };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
