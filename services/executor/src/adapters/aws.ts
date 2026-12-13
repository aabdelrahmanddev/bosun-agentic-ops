import { type EventBridgeClient, PutEventsCommand } from '@aws-sdk/client-eventbridge';
import { type KMSClient, SignCommand } from '@aws-sdk/client-kms';
import {
  GetObjectCommand,
  NoSuchKey,
  PutObjectCommand,
  type S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';
import { GetSecretValueCommand, type SecretsManagerClient } from '@aws-sdk/client-secrets-manager';
import { ListTagsForResourceCommand, type SFNClient } from '@aws-sdk/client-sfn';
import { SendMessageCommand, type SQSClient } from '@aws-sdk/client-sqs';
import { GetParameterCommand, type SSMClient } from '@aws-sdk/client-ssm';
import {
  type Environment,
  RUN_EVENT_DETAIL_TYPE,
  RUN_EVENT_SOURCE,
  type StageName,
  type TenantId,
  type TenantParameter,
  tenantObjectPrefix,
  tenantParameterName,
} from '@bosun/contracts';
import type { Signer } from '@bosun/core';
import type {
  EventSink,
  ObjectStore,
  Secrets,
  StateMachineTags,
  TenantParameters,
  WorkQueue,
} from '../ports.ts';

/**
 * The executor's small AWS adapters. Each call carries the task's signal and its own time-out; nothing here
 * decides anything.
 */

const CALL_TIMEOUT_MS = 3000;
const abortSignal = (signal: AbortSignal, timeoutMs = CALL_TIMEOUT_MS) =>
  AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);

export function sfnTags(client: SFNClient): StateMachineTags {
  return {
    async tagsOf(arn, signal) {
      const output = await client.send(new ListTagsForResourceCommand({ resourceArn: arn }), {
        abortSignal: abortSignal(signal),
      });
      const tags: Record<string, string> = {};
      for (const tag of output.tags ?? []) {
        if (tag.key !== undefined && tag.value !== undefined) tags[tag.key] = tag.value;
      }
      return tags;
    },
  };
}

/**
 * Objects of one tenant in the data bucket. Every key must start with the tenant's id: IAM holds the tenant
 * session to it anyway, and the check here turns a wrong key into a clear error instead of an AccessDenied.
 */
export function s3Store(options: {
  readonly client: S3Client;
  readonly bucket: string;
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly signal: AbortSignal;
}): ObjectStore {
  const { client, bucket: Bucket } = options;
  const allowed = [tenantObjectPrefix(options.tenantId, options.environment), `${options.tenantId}/bundles/`];
  const check = (key: string) => {
    if (!allowed.some((prefix) => key.startsWith(prefix)))
      throw new Error('An object key outside the tenant prefix.');
  };
  return {
    async getText(key) {
      check(key);
      try {
        const output = await client.send(new GetObjectCommand({ Bucket, Key: key }), {
          abortSignal: abortSignal(options.signal, 10_000),
        });
        return output.Body === undefined ? undefined : await output.Body.transformToString('utf-8');
      } catch (error) {
        if (error instanceof NoSuchKey) return undefined;
        throw error;
      }
    },
    async putIfAbsent(key, body) {
      check(key);
      try {
        await client.send(
          new PutObjectCommand({
            Bucket,
            Key: key,
            Body: body,
            ContentType: 'application/json',
            // Create-only, and a checksum because the bucket has Object Lock.
            IfNoneMatch: '*',
            ChecksumAlgorithm: 'SHA256',
          }),
          { abortSignal: abortSignal(options.signal, 10_000) },
        );
        return true;
      } catch (error) {
        if (error instanceof S3ServiceException && error.$metadata.httpStatusCode === 412) return false;
        throw error;
      }
    },
  };
}

export function secretsStore(client: SecretsManagerClient, signal: AbortSignal): Secrets {
  return {
    async getSecret(name) {
      const output = await client.send(new GetSecretValueCommand({ SecretId: name }), {
        abortSignal: abortSignal(signal),
      });
      if (output.SecretString === undefined) throw new Error('The secret has no string value.');
      return output.SecretString;
    },
  };
}

const parameterCache = new Map<string, { value: string; until: number }>();
const PARAMETER_CACHE_MS = 5 * 60 * 1000;

/**
 * The tenant environment's parameters, read through its tenant session and kept for five minutes by full name
 * (so per tenant environment): a redeployed gateway URL or model profile is picked up within that time.
 */
export function tenantParameters(options: {
  readonly client: SSMClient;
  readonly stage: StageName;
  readonly tenantId: TenantId;
  readonly environment: Environment;
  readonly signal: AbortSignal;
}): TenantParameters {
  return {
    async get(parameter: TenantParameter) {
      const name = tenantParameterName(options.stage, options.tenantId, options.environment, parameter);
      const cached = parameterCache.get(name);
      if (cached !== undefined && cached.until > Date.now()) return cached.value;
      const output = await options.client.send(new GetParameterCommand({ Name: name }), {
        abortSignal: abortSignal(options.signal),
      });
      const value = output.Parameter?.Value;
      if (value === undefined) throw new Error('A tenant parameter has no value.');
      parameterCache.set(name, { value, until: Date.now() + PARAMETER_CACHE_MS });
      return value;
    },
  };
}

/** KMS `Sign` with the cell's run-context key (ECC_NIST_P256, ECDSA_SHA_256, DER signature). */
export function kmsSigner(client: KMSClient, keyArn: string): Signer {
  return {
    keyId: keyArn,
    async sign(message, signal) {
      const output = await client.send(
        new SignCommand({
          KeyId: keyArn,
          Message: message,
          MessageType: 'RAW',
          SigningAlgorithm: 'ECDSA_SHA_256',
        }),
        { abortSignal: signal === undefined ? AbortSignal.timeout(CALL_TIMEOUT_MS) : abortSignal(signal) },
      );
      if (output.Signature === undefined) throw new Error('KMS returned no signature.');
      return output.Signature;
    },
  };
}

/** `PutEvents` takes at most 10 entries per call. */
const EVENTS_PER_CALL = 10;

export function eventBridgeSink(client: EventBridgeClient, busArn: string): EventSink {
  return {
    async put(events, resources, signal) {
      for (let start = 0; start < events.length; start += EVENTS_PER_CALL) {
        const batch = events.slice(start, start + EVENTS_PER_CALL);
        const output = await client.send(
          new PutEventsCommand({
            Entries: batch.map((event) => ({
              EventBusName: busArn,
              Source: RUN_EVENT_SOURCE,
              DetailType: RUN_EVENT_DETAIL_TYPE,
              Detail: JSON.stringify(event),
              Resources: [...resources],
              Time: new Date(event.time),
            })),
          }),
          { abortSignal: abortSignal(signal) },
        );
        if ((output.FailedEntryCount ?? 0) > 0)
          throw new Error('EventBridge did not accept every run event.');
      }
    },
  };
}

export function sqsQueue(client: SQSClient, queueUrl: string): WorkQueue {
  const send = async (body: string, signal: AbortSignal) => {
    await client.send(new SendMessageCommand({ QueueUrl: queueUrl, MessageBody: body }), {
      abortSignal: abortSignal(signal),
    });
  };
  return {
    sendApproval: (message, signal) => send(JSON.stringify(message), signal),
    sendOperator: (message, signal) => send(JSON.stringify(message), signal),
  };
}
