import { WEBHOOK } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { deliverWebhook, signedHeaders, webhookSignature } from '../src/lib/webhook.ts';

const SECRET = 'whsec_demo_0123456789abcdef0123456789abcdef';
const BODY = '{"shipmentRef":"HF-SEA-10023"}';
const TIMESTAMP = 1_765_620_000;
const RUN_ID = 'run_01JF0000000000000000000000';

describe('webhook signature', () => {
  it('is HMAC-SHA256 over "<timestamp>.<raw body>", hex, prefixed v1=', () => {
    // Computed independently: printf '%s' '1765620000.<body>' | openssl dgst -sha256 -hmac '<secret>'
    expect(webhookSignature(SECRET, TIMESTAMP, BODY)).toBe(
      'v1=e4d7724438be45fd072b7bb08bbee0ac95fd60afd2cb0ad285ad5ba2941d93f6',
    );
  });

  it('changes with any byte of the body', () => {
    expect(webhookSignature(SECRET, TIMESTAMP, `${BODY} `)).not.toBe(
      webhookSignature(SECRET, TIMESTAMP, BODY),
    );
  });

  it('puts signature, timestamp and delivery id in the contract headers', () => {
    const headers = signedHeaders(SECRET, TIMESTAMP, BODY, 'delivery-1');
    expect(headers[WEBHOOK.headers.signature]).toBe(webhookSignature(SECRET, TIMESTAMP, BODY));
    expect(headers[WEBHOOK.headers.timestamp]).toBe(String(TIMESTAMP));
    expect(headers[WEBHOOK.headers.delivery]).toBe('delivery-1');
  });
});

interface Captured {
  url: string;
  headers: Record<string, string>;
  body: string;
}

function fakeFetch(
  answers: readonly { status: number; body: unknown }[],
  captured: Captured[],
): typeof fetch {
  let index = 0;
  return async (input, init) => {
    const headers = new Headers(init?.headers);
    captured.push({
      url: String(input),
      headers: Object.fromEntries(headers.entries()),
      body: typeof init?.body === 'string' ? init.body : '',
    });
    const answer = answers[Math.min(index, answers.length - 1)];
    index += 1;
    return new Response(JSON.stringify(answer?.body ?? {}), {
      status: answer?.status ?? 500,
      headers: { 'content-type': 'application/json' },
    });
  };
}

describe('webhook delivery', () => {
  it('posts the raw body to /hooks/<hookId> with a valid signature and returns the run id', async () => {
    const captured: Captured[] = [];
    const accepted = await deliverWebhook({
      baseUrl: 'https://platform.example',
      hookId: 'hk_01JF0000000000000000000000',
      secret: SECRET,
      rawBody: BODY,
      now: () => TIMESTAMP * 1000,
      fetch: fakeFetch([{ status: 202, body: { runId: RUN_ID } }], captured),
    });
    expect(accepted.runId).toBe(RUN_ID);
    expect(captured).toHaveLength(1);
    const [request] = captured;
    expect(request?.url).toBe('https://platform.example/hooks/hk_01JF0000000000000000000000');
    expect(request?.body).toBe(BODY);
    expect(request?.headers[WEBHOOK.headers.signature]).toBe(webhookSignature(SECRET, TIMESTAMP, BODY));
  });

  it('retries a 503 with the same delivery id and signature, so the platform starts one run', async () => {
    const captured: Captured[] = [];
    const accepted = await deliverWebhook({
      baseUrl: 'https://platform.example',
      hookId: 'hk_01JF0000000000000000000000',
      secret: SECRET,
      rawBody: BODY,
      now: () => TIMESTAMP * 1000,
      fetch: fakeFetch(
        [
          { status: 503, body: { error: { code: 'upstream_timeout', message: 'busy' } } },
          { status: 200, body: { runId: RUN_ID } },
        ],
        captured,
      ),
    });
    expect(accepted.runId).toBe(RUN_ID);
    expect(captured).toHaveLength(2);
    const [first, second] = captured;
    expect(second?.headers[WEBHOOK.headers.delivery]).toBe(first?.headers[WEBHOOK.headers.delivery]);
    expect(second?.headers[WEBHOOK.headers.signature]).toBe(first?.headers[WEBHOOK.headers.signature]);
  });

  it('does not retry a refused signature', async () => {
    const captured: Captured[] = [];
    await expect(
      deliverWebhook({
        baseUrl: 'https://platform.example',
        hookId: 'hk_01JF0000000000000000000000',
        secret: SECRET,
        rawBody: BODY,
        fetch: fakeFetch(
          [{ status: 401, body: { error: { code: 'unauthenticated', message: 'bad signature' } } }],
          captured,
        ),
      }),
    ).rejects.toMatchObject({ code: 'unauthenticated' });
    expect(captured).toHaveLength(1);
  });
});
