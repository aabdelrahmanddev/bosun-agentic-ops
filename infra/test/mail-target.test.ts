import { Sha256 } from '@aws-crypto/sha256-js';
import { SignatureV4 } from '@smithy/signature-v4';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { handler, signedHeaders } from '../lib/lambda/mail-target.ts';

/**
 * The mail target signs its one request itself (no SES client is installed). The signature is compared
 * with the AWS SDK's own signer, which is present as a dependency of the installed clients.
 */
describe('mail target', () => {
  const credentials = {
    accessKeyId: 'AKIDEXAMPLE',
    secretAccessKey: 'wJalrXUtnFEMI/K7MDENG+bPxRfiCYEXAMPLEKEY',
  };
  const now = new Date('2026-12-13T10:20:30.000Z');
  const body = JSON.stringify({
    FromEmailAddress: 'from@example.com',
    Destination: { ToAddresses: ['to@example.com'] },
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it.each([undefined, 'session-token-example'])(
    'signs like the SDK signer (session token: %s)',
    async (sessionToken) => {
      const ours = signedHeaders({
        host: 'email.us-east-1.amazonaws.com',
        path: '/v2/email/outbound-emails',
        region: 'us-east-1',
        body,
        ...credentials,
        sessionToken,
        now,
      });
      const signer = new SignatureV4({
        service: 'ses',
        region: 'us-east-1',
        sha256: Sha256,
        credentials: { ...credentials, ...(sessionToken === undefined ? {} : { sessionToken }) },
        applyChecksum: false,
      });
      const reference = await signer.sign(
        {
          method: 'POST',
          protocol: 'https:',
          hostname: 'email.us-east-1.amazonaws.com',
          path: '/v2/email/outbound-emails',
          headers: { host: 'email.us-east-1.amazonaws.com', 'content-type': 'application/json' },
          body,
        },
        { signingDate: now },
      );
      expect(ours.authorization).toBe(reference.headers.authorization);
      expect(ours['x-amz-date']).toBe(reference.headers['x-amz-date']);
    },
  );

  function stubEnvironment() {
    vi.stubEnv('AWS_REGION', 'us-east-1');
    vi.stubEnv('AWS_ACCESS_KEY_ID', credentials.accessKeyId);
    vi.stubEnv('AWS_SECRET_ACCESS_KEY', credentials.secretAccessKey);
    vi.stubEnv('MAIL_FROM', 'notifications@example.com');
  }

  it('sends from the configured address only, whatever the arguments say', async () => {
    stubEnvironment();
    const fetchMock = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ MessageId: 'abc-123' }),
    );
    vi.stubGlobal('fetch', fetchMock);
    const result = await handler(
      { to: 'ops@example.com', subject: 'Re-weigh fee', body: 'Posted.' },
      { clientContext: { custom: { bedrockAgentCoreToolName: 'mail___sendEmail' } } },
    );
    expect(result).toEqual({ messageId: 'abc-123' });
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] ?? [];
    expect(url).toBe('https://email.us-east-1.amazonaws.com/v2/email/outbound-emails');
    const sent = JSON.parse(String(init?.body)) as {
      FromEmailAddress: string;
      Destination: { ToAddresses: string[] };
    };
    expect(sent.FromEmailAddress).toBe('notifications@example.com');
    expect(sent.Destination.ToAddresses).toEqual(['ops@example.com']);
  });

  it('refuses arguments outside the tool schema, and another tool name, before any request', async () => {
    stubEnvironment();
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    await expect(handler({ to: 'not-an-address', subject: 's', body: 'b' }, {})).rejects.toThrow();
    await expect(
      handler({ to: 'ops@example.com', subject: 's', body: 'b', from: 'evil@example.com' }, {}),
    ).rejects.toThrow();
    await expect(
      handler(
        { to: 'ops@example.com', subject: 's', body: 'b' },
        { clientContext: { custom: { bedrockAgentCoreToolName: 'mail___deleteMailbox' } } },
      ),
    ).rejects.toThrow(/Unknown tool/);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('fails with the status only when SES refuses, without repeating the recipient', async () => {
    stubEnvironment();
    vi.stubGlobal(
      'fetch',
      vi.fn(
        async () =>
          new Response('{"message":"Email address is not verified: ops@example.com"}', { status: 400 }),
      ),
    );
    const failure = handler({ to: 'ops@example.com', subject: 's', body: 'b' }, {});
    await expect(failure).rejects.toThrow(/status 400/);
    await expect(failure).rejects.not.toThrow(/ops@example\.com/);
  });
});
