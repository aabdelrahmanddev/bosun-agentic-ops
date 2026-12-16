import { SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { SSMClient } from '@aws-sdk/client-ssm';
import { PlatformError } from '@bosun/contracts';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { createParameterReader, createSecretStringReader } from '../src/adapters/aws-reads.ts';

/**
 * The real SDK clients against a fake request handler: their serializer, signer and error deserializer run,
 * and nothing leaves the process.
 */

const WireRequestSchema = z.object({
  method: z.string(),
  hostname: z.string(),
  path: z.string(),
  headers: z.record(z.string(), z.string()),
  // JSON protocols send bytes (a Uint8Array subclass in SDK 3.11xx); a string is accepted too.
  body: z
    .union([z.string(), z.instanceof(Uint8Array).transform((bytes) => new TextDecoder().decode(bytes))])
    .optional(),
});
type WireRequest = z.infer<typeof WireRequestSchema>;

type Reply = { readonly status: number; readonly body: unknown } | 'hang';

function fakeHandler(reply: (request: WireRequest) => Reply) {
  const seen: { request: WireRequest; signalled: boolean }[] = [];
  const handler = {
    async handle(raw: unknown, options?: { abortSignal?: unknown }) {
      const parsed = WireRequestSchema.parse(raw);
      const request = {
        ...parsed,
        headers: Object.fromEntries(Object.entries(parsed.headers).map(([k, v]) => [k.toLowerCase(), v])),
      };
      const signal = options?.abortSignal instanceof AbortSignal ? options.abortSignal : undefined;
      seen.push({ request, signalled: signal !== undefined });
      const answer = reply(request);
      if (answer === 'hang') {
        // Like the SDK's own handler: nothing comes back, and the call ends only when its signal aborts.
        // A signal that aborted before the handler was reached rejects at once, as in NodeHttpHandler.
        await new Promise<never>((_resolve, reject) => {
          if (signal?.aborted) reject(signal.reason);
          signal?.addEventListener('abort', () => reject(signal.reason));
        });
        throw new Error('unreachable');
      }
      return {
        response: {
          statusCode: answer.status,
          headers: { 'content-type': 'application/x-amz-json-1.1' },
          body: new TextEncoder().encode(JSON.stringify(answer.body)),
        },
      };
    },
    updateHttpClientConfig: () => undefined,
    httpHandlerConfigs: () => ({}),
  };
  return { handler, seen };
}

const clientConfig = (handler: ReturnType<typeof fakeHandler>['handler']) => ({
  region: 'eu-central-1',
  credentials: { accessKeyId: 'AKIDEXAMPLE', secretAccessKey: 'test-secret-key' },
  requestHandler: handler,
  // One attempt, so an error case answers at once instead of after the standard-mode back-off.
  maxAttempts: 1,
});

const signal = () => new AbortController().signal;
const SECRET_NAME = 'bosun/dev/hanse/test/lane/agent';
const PARAMETER_NAME = '/bosun/dev/tenants/hanse/test/agent-context-arn';

async function failure(promise: Promise<unknown>): Promise<PlatformError> {
  const thrown = await promise.then(
    () => undefined,
    (error: unknown) => error,
  );
  if (!(thrown instanceof PlatformError)) throw new Error('expected a PlatformError');
  return thrown;
}

describe('the lane client secret', () => {
  it('is read with GetSecretValue, signed, and with the caller-bounded signal', async () => {
    const { handler, seen } = fakeHandler(() => ({
      status: 200,
      body: { Name: SECRET_NAME, SecretString: '{"clientId":"a","clientSecret":"b"}' },
    }));
    const read = createSecretStringReader(new SecretsManagerClient(clientConfig(handler)), SECRET_NAME);
    expect(await read(signal())).toBe('{"clientId":"a","clientSecret":"b"}');
    const call = seen[0];
    expect(call?.signalled).toBe(true);
    expect(call?.request.hostname).toBe('secretsmanager.eu-central-1.amazonaws.com');
    expect(call?.request.headers['x-amz-target']).toBe('secretsmanager.GetSecretValue');
    expect(call?.request.headers.authorization).toMatch(
      /^AWS4-HMAC-SHA256 Credential=AKIDEXAMPLE\/\d{8}\/eu-central-1\/secretsmanager\/aws4_request/,
    );
    expect(JSON.parse(call?.request.body ?? '')).toEqual({ SecretId: SECRET_NAME });
  });

  it('fails on a secret without a string value', async () => {
    const { handler } = fakeHandler(() => ({ status: 200, body: { Name: SECRET_NAME } }));
    const read = createSecretStringReader(new SecretsManagerClient(clientConfig(handler)), SECRET_NAME);
    expect((await failure(read(signal()))).message).toBe('The secret has no string value.');
  });

  it('keeps only the AWS error name of a failure', async () => {
    const { handler } = fakeHandler(() => ({
      status: 400,
      body: { __type: 'ResourceNotFoundException', message: `no secret named ${SECRET_NAME}` },
    }));
    const read = createSecretStringReader(new SecretsManagerClient(clientConfig(handler)), SECRET_NAME);
    const error = await failure(read(signal()));
    expect(error.code).toBe('internal');
    expect(error.details).toEqual({ awsError: 'ResourceNotFoundException' });
    expect(error.message).not.toContain(SECRET_NAME);
  });

  it('gives up after its timeout with upstream_timeout', async () => {
    const { handler } = fakeHandler(() => 'hang');
    const read = createSecretStringReader(new SecretsManagerClient(clientConfig(handler)), SECRET_NAME, 20);
    const started = Date.now();
    const error = await failure(read(signal()));
    expect(error.code).toBe('upstream_timeout');
    expect(Date.now() - started).toBeLessThan(2_000);
  });
});

describe('the agent context ARN parameter', () => {
  it('is read with GetParameter', async () => {
    const arn = 'arn:aws:context:eu-central-1:123456789012:agent-context/ac-1';
    const { handler, seen } = fakeHandler(() => ({
      status: 200,
      body: { Parameter: { Name: PARAMETER_NAME, Type: 'String', Value: arn, Version: 1 } },
    }));
    const read = createParameterReader(new SSMClient(clientConfig(handler)), PARAMETER_NAME);
    expect(await read(signal())).toBe(arn);
    expect(seen[0]?.request.hostname).toBe('ssm.eu-central-1.amazonaws.com');
    expect(seen[0]?.request.headers['x-amz-target']).toBe('AmazonSSM.GetParameter');
    expect(JSON.parse(seen[0]?.request.body ?? '')).toEqual({ Name: PARAMETER_NAME });
  });

  it('answers undefined while the parameter does not exist', async () => {
    const { handler } = fakeHandler(() => ({
      status: 400,
      body: { __type: 'ParameterNotFound', message: '' },
    }));
    const read = createParameterReader(new SSMClient(clientConfig(handler)), PARAMETER_NAME);
    expect(await read(signal())).toBeUndefined();
  });

  it('maps throttling to rate_limited and a refusal to internal', async () => {
    const throttled = fakeHandler(() => ({
      status: 400,
      body: { __type: 'ThrottlingException', message: 'Rate exceeded' },
    }));
    const denied = fakeHandler(() => ({
      status: 400,
      body: { __type: 'AccessDeniedException', message: `not authorized on ${PARAMETER_NAME}` },
    }));
    const throttledError = await failure(
      createParameterReader(new SSMClient(clientConfig(throttled.handler)), PARAMETER_NAME)(signal()),
    );
    expect(throttledError.code).toBe('rate_limited');
    const deniedError = await failure(
      createParameterReader(new SSMClient(clientConfig(denied.handler)), PARAMETER_NAME)(signal()),
    );
    expect(deniedError.code).toBe('internal');
    expect(deniedError.details).toEqual({ awsError: 'AccessDeniedException' });
    expect(deniedError.message).not.toContain(PARAMETER_NAME);
  });

  it('stops when the caller aborts', async () => {
    const { handler } = fakeHandler(() => 'hang');
    const read = createParameterReader(new SSMClient(clientConfig(handler)), PARAMETER_NAME);
    const controller = new AbortController();
    const pending = failure(read(controller.signal));
    controller.abort();
    expect((await pending).code).toBe('upstream_timeout');
  });
});
