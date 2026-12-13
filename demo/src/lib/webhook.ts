import { createHmac, randomUUID } from 'node:crypto';
import {
  buildPath,
  PlatformError,
  type TriggerAccepted,
  TriggerAcceptedSchema,
  WEBHOOK,
} from '@bosun/contracts';
import { errorFromResponse, httpCall, parseJson } from './http.ts';
import { retryIdempotent } from './retry.ts';

/**
 * The carrier's side of the trigger endpoint (`WEBHOOK` in the contracts): sign `<timestamp>.<raw body>` with
 * the hook's secret (HMAC-SHA256, hex, prefixed `v1=`) and post it. This is a client of the platform, as the
 * carrier's system would be; it runs nothing of the platform.
 */

export interface SignedHeaders {
  readonly [header: string]: string;
}

/** `v1=<hex>` over `<timestamp>.<rawBody>`. The secret is used as its UTF-8 bytes, as the platform shows it. */
export function webhookSignature(secret: string, timestampSeconds: number, rawBody: string): string {
  const mac = createHmac('sha256', Buffer.from(secret, 'utf8'))
    .update(`${timestampSeconds}.${rawBody}`, 'utf8')
    .digest('hex');
  return `${WEBHOOK.signaturePrefix}${mac}`;
}

/** The headers of one delivery. The delivery id makes a repeated post start nothing new (contracts). */
export function signedHeaders(
  secret: string,
  timestampSeconds: number,
  rawBody: string,
  deliveryId: string,
): SignedHeaders {
  return {
    'content-type': 'application/json',
    [WEBHOOK.headers.timestamp]: String(timestampSeconds),
    [WEBHOOK.headers.signature]: webhookSignature(secret, timestampSeconds, rawBody),
    [WEBHOOK.headers.delivery]: deliveryId,
  };
}

export interface WebhookDelivery {
  readonly baseUrl: string;
  readonly hookId: string;
  readonly secret: string;
  /** Sent byte for byte as signed. */
  readonly rawBody: string;
  readonly now?: () => number;
  readonly fetch?: typeof fetch;
}

/**
 * Posts the manifest and returns the run id. Retried with backoff: the delivery id and the signature stay
 * the same across attempts, so the platform answers a repeat with the run the first delivery started.
 */
export async function deliverWebhook(delivery: WebhookDelivery): Promise<TriggerAccepted> {
  const now = delivery.now ?? Date.now;
  const timestamp = Math.floor(now() / 1000);
  const headers = signedHeaders(delivery.secret, timestamp, delivery.rawBody, randomUUID());
  const url = `${delivery.baseUrl}${buildPath(WEBHOOK.path, { hookId: delivery.hookId })}`;
  return retryIdempotent(async (_attempt, signal) => {
    const response = await httpCall(
      { url, method: 'POST', headers, body: delivery.rawBody, timeoutMs: 20_000, signal },
      delivery.fetch,
    );
    const body = parseJson(response.text);
    if (response.status !== 202 && response.status !== 200) throw errorFromResponse(response.status, body);
    const accepted = TriggerAcceptedSchema.safeParse(body);
    if (!accepted.success) {
      throw new PlatformError('internal', 'The trigger endpoint did not answer with a run id.');
    }
    return accepted.data;
  });
}
