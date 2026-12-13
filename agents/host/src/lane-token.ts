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
  /** A token valid for at least `REFRESH_MARGIN_SECONDS` more. */
  token(signal: AbortSignal): Promise<string>;
}

/** Refresh this long before expiry, so a token never expires in the middle of a step's tool calls. */
export const REFRESH_MARGIN_SECONDS = 120;
const CALL_TIMEOUT_MS = 5_000;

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
  let cached: { token: string; refreshAt: number } | undefined;
  // One refresh at a time: concurrent invocations share the request instead of each asking for a token.
  let inflight: Promise<string> | undefined;

  const credentials = async (signal: AbortSignal): Promise<LaneClientCredentials> => {
    const parsed = LaneClientSecretSchema.safeParse(safeJson(await deps.readSecret(signal)));
    if (!parsed.success) throw new PlatformError('internal', 'The lane client secret is not well-formed.');
    return parsed.data;
  };

  const fetchToken = async (signal: AbortSignal): Promise<string> => {
    const client = await credentials(signal);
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
    const now = deps.clock.now().getTime();
    cached = {
      token: parsed.data.access_token,
      refreshAt: now + Math.max(0, parsed.data.expires_in - REFRESH_MARGIN_SECONDS) * 1000,
    };
    return parsed.data.access_token;
  };

  return {
    async token(signal) {
      if (cached !== undefined && deps.clock.now().getTime() < cached.refreshAt) return cached.token;
      inflight ??= fetchToken(signal).finally(() => {
        inflight = undefined;
      });
      return inflight;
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
