import { z } from 'zod';
import { SANDBOX_RESOURCE_SERVER_ID } from '../../../infra/lib/names.ts';
import { httpCall, parseJson } from './http.ts';
import { HttpStatusError, retryIdempotent } from './retry.ts';

/**
 * The sandbox TMS's administrative switches (reset, faults, change log), called with the admin client's
 * client-credentials token (scopes `tms/access`, `tms/admin` and the admin dataset's scope). The demo uses them
 * to set the stage and to prove the outcome from the system of record's side; they are not part of the tool
 * surface the agents see, which goes through the gateway only.
 *
 * The response schemas are the few fields the demo reads, kept local so the demo does not depend on the
 * service's package. Unknown fields pass through.
 */

const CALL_MS = 20_000;

export const AdminClientSecretSchema = z.object({
  clientId: z.string().min(1),
  clientSecret: z.string().min(1),
});
export type AdminClientSecret = z.infer<typeof AdminClientSecretSchema>;

const TokenResponseSchema = z.object({
  access_token: z.string().min(1),
  expires_in: z.number().int().positive(),
});

export const ResetResultSchema = z.object({
  dataset: z.string(),
  shipments: z.number().int(),
  containers: z.number().int(),
  events: z.number().int(),
  /** The seed's charges, restored. */
  charges: z.number().int(),
  /**
   * Charges posted since the previous reset, voided and kept on their shipments. Absent from a TMS deployed
   * before resets voided charges (that one deleted them).
   */
  voidedCharges: z.number().int().optional(),
  changeId: z.string(),
});
export type ResetResult = z.infer<typeof ResetResultSchema>;

/** One line about a reset, for the runner's and the reset command's output. */
export function describeReset(reset: ResetResult): string {
  const voided =
    reset.voidedCharges === undefined
      ? ''
      : `; ${reset.voidedCharges} charge(s) posted since the last reset voided, not deleted`;
  return `dataset ${reset.dataset}: ${reset.shipments} shipments, ${reset.containers} containers, ${reset.charges} seed charges${voided}`;
}

export const FaultSchema = z.object({
  operation: z.string(),
  mode: z.string(),
  remaining: z.number().int(),
  delayMs: z.number().int(),
  armed: z.boolean(),
  updatedAt: z.string(),
});
export type Fault = z.infer<typeof FaultSchema>;
const FaultListSchema = z.object({ faults: z.array(FaultSchema) });

export const ChangeEntrySchema = z.object({
  changeId: z.string(),
  time: z.string(),
  operation: z.string(),
  reference: z.string().nullable(),
  clientRef: z.string().nullable(),
  actor: z.string(),
  before: z.record(z.string(), z.unknown()).nullable(),
  after: z.record(z.string(), z.unknown()).nullable(),
});
export type ChangeEntry = z.infer<typeof ChangeEntrySchema>;
const ChangeLogSchema = z.object({ entries: z.array(ChangeEntrySchema) });

export const ShipmentSchema = z.object({
  reference: z.string(),
  status: z.string(),
  containers: z.array(
    z.object({ containerNo: z.string(), declaredKg: z.number(), correctedKg: z.number().nullable() }),
  ),
  charges: z.array(
    z.object({
      chargeId: z.string(),
      containerNo: z.string(),
      chargeType: z.string(),
      amountMinor: z.number().int(),
      currency: z.string(),
      status: z.string(),
    }),
  ),
});
export type Shipment = z.infer<typeof ShipmentSchema>;

export interface SandboxAdminOptions {
  readonly apiUrl: string;
  readonly tokenEndpoint: string;
  readonly client: AdminClientSecret;
  /** The dataset the admin client is allowed (`settings.tmsAdminDataset` in the infrastructure). */
  readonly dataset: string;
  readonly fetch?: typeof fetch;
}

export class SandboxAdmin {
  private token: { value: string; expiresAt: number } | undefined;
  private readonly fetchImpl: typeof fetch;

  constructor(private readonly options: SandboxAdminOptions) {
    this.fetchImpl = options.fetch ?? fetch;
  }

  get dataset(): string {
    return this.options.dataset;
  }

  /** A client-credentials token, reused until a minute before it expires. Asking for one has no side effect. */
  private async accessToken(signal?: AbortSignal): Promise<string> {
    if (this.token !== undefined && this.token.expiresAt - Date.now() > 60_000) return this.token.value;
    const scope = [
      `${SANDBOX_RESOURCE_SERVER_ID}/access`,
      `${SANDBOX_RESOURCE_SERVER_ID}/admin`,
      `${SANDBOX_RESOURCE_SERVER_ID}/dataset.${this.options.dataset}`,
    ].join(' ');
    const basic = Buffer.from(`${this.options.client.clientId}:${this.options.client.clientSecret}`).toString(
      'base64',
    );
    const response = await retryIdempotent(
      async () => {
        const answer = await httpCall(
          {
            url: this.options.tokenEndpoint,
            method: 'POST',
            headers: { authorization: `Basic ${basic}`, 'content-type': 'application/x-www-form-urlencoded' },
            body: new URLSearchParams({ grant_type: 'client_credentials', scope }).toString(),
            timeoutMs: CALL_MS,
            ...(signal === undefined ? {} : { signal }),
          },
          this.fetchImpl,
        );
        if (answer.status !== 200)
          throw new HttpStatusError(answer.status, 'The sandbox token endpoint refused.');
        return answer;
      },
      signal === undefined ? {} : { signal },
    );
    const parsed = TokenResponseSchema.parse(parseJson(response.text));
    this.token = { value: parsed.access_token, expiresAt: Date.now() + parsed.expires_in * 1000 };
    return parsed.access_token;
  }

  /**
   * One admin call. Every admin call the demo makes is idempotent (a reset to the seed, a fault set to an
   * absolute count, reads), so each one is retried on transient failures.
   */
  private async request<T>(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    schema: z.ZodType<T>,
    body?: unknown,
    signal?: AbortSignal,
  ): Promise<T> {
    const answer = await retryIdempotent(
      async () => {
        const token = await this.accessToken(signal);
        const response = await httpCall(
          {
            url: `${this.options.apiUrl}${path}`,
            method,
            headers: {
              authorization: `Bearer ${token}`,
              accept: 'application/json',
              ...(body === undefined ? {} : { 'content-type': 'application/json' }),
            },
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            timeoutMs: CALL_MS,
            ...(signal === undefined ? {} : { signal }),
          },
          this.fetchImpl,
        );
        if (response.status < 200 || response.status > 299) {
          throw new HttpStatusError(
            response.status,
            `The sandbox answered ${response.status} to ${method} ${path}.`,
          );
        }
        return response;
      },
      signal === undefined ? {} : { signal },
    );
    return schema.parse(parseJson(answer.text));
  }

  /** Restores the dataset's seed and disarms every fault. */
  reset(signal?: AbortSignal): Promise<ResetResult> {
    return this.request('POST', '/admin/reset', ResetResultSchema, undefined, signal);
  }

  /** Arms (or with `remaining: 0` disarms) the fault that commits a write and then drops its response. */
  async armFault(operation: string, remaining: number, signal?: AbortSignal): Promise<Fault[]> {
    const result = await this.request(
      'PUT',
      '/admin/faults',
      FaultListSchema,
      { operation, mode: 'commit_then_drop_response', remaining },
      signal,
    );
    return result.faults;
  }

  async faults(signal?: AbortSignal): Promise<Fault[]> {
    return (await this.request('GET', '/admin/faults', FaultListSchema, undefined, signal)).faults;
  }

  /** The change log since the last reset, so a rehearsal never counts the previous one. */
  async changeLog(reference: string, signal?: AbortSignal): Promise<ChangeEntry[]> {
    const query = new URLSearchParams({ reference, sinceLastReset: 'true', limit: '500' });
    return (
      await this.request('GET', `/admin/change-log?${query.toString()}`, ChangeLogSchema, undefined, signal)
    ).entries;
  }

  shipment(reference: string, signal?: AbortSignal): Promise<Shipment> {
    return this.request(
      'GET',
      `/shipments/${encodeURIComponent(reference)}`,
      ShipmentSchema,
      undefined,
      signal,
    );
  }
}

/** What the change log says about one write: how many times the system of record applied it. */
export function appliedChanges(
  entries: readonly ChangeEntry[],
  operation: string,
  clientRef?: string,
): ChangeEntry[] {
  return entries.filter(
    (entry) => entry.operation === operation && (clientRef === undefined || entry.clientRef === clientRef),
  );
}
