import { createHash } from 'node:crypto';
import {
  type Environment,
  type JsonObject,
  type Lane,
  policySessionId,
  type RecordedCallAnswer,
  RecordedCallAnswerSchema,
  RecordedCallObjectSchema,
  type RunId,
  RunIdSchema,
  recordedCallAnswerKey,
  recordedCallKey,
  StepIdSchema,
  type TenantId,
} from '@bosun/contracts';
import type { FakeObjects } from './fakes.ts';

/** One call as the interceptors would record it into the fake bucket, with its answer when given. */
export interface CallToRecord {
  readonly tenantId: TenantId;
  readonly environment?: Environment;
  readonly runId: string;
  readonly tool: string;
  readonly input: JsonObject;
  readonly at: string;
  readonly lane?: Lane;
  /** The policy-session generation; 0 when absent. */
  readonly gen?: number;
  readonly answer?: Pick<RecordedCallAnswer, 'verdict' | 'outcome'> & { readonly at?: string };
  /** Tells calls of the same run, tool and time apart. */
  readonly nonce?: string;
}

/** Writes the call (and its answer) as the interceptors do, and returns the call's request tag. */
export function recordCall(objects: FakeObjects, call: CallToRecord): string {
  const environment = call.environment ?? 'test';
  const runId: RunId = RunIdSchema.parse(call.runId);
  const requestTag = createHash('sha256')
    .update(`${call.runId}\n${call.tool}\n${call.at}\n${call.nonce ?? ''}`)
    .digest('hex');
  const record = RecordedCallObjectSchema.parse({
    version: 1,
    tenantId: call.tenantId,
    environment,
    runId,
    stepId: StepIdSchema.parse('investigate'),
    requestTag,
    policySessionId: policySessionId(runId, call.gen ?? 0),
    tool: call.tool,
    lane: call.lane ?? 'agent',
    input: call.input,
    at: call.at,
    recordedBy: 'request_interceptor',
  });
  const key = recordedCallKey(call.tenantId, environment, runId, record.requestTag);
  objects.put(key, JSON.stringify(record), 'application/json');
  objects.modified.set(key, call.at);
  if (call.answer !== undefined) {
    const answeredAt = call.answer.at ?? new Date(Date.parse(call.at) + 1000).toISOString();
    const answer = RecordedCallAnswerSchema.parse({
      version: 1,
      runId,
      requestTag: record.requestTag,
      verdict: call.answer.verdict,
      outcome: call.answer.outcome,
      answeredAt,
    });
    const answerKey = recordedCallAnswerKey(call.tenantId, environment, runId, record.requestTag);
    objects.put(answerKey, JSON.stringify(answer), 'application/json');
    objects.modified.set(answerKey, answeredAt);
  }
  return requestTag;
}
