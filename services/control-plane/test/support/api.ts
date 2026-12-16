import { type AnyRouteName, allRoutes, buildPath } from '@bosun/contracts';
import type { LightMyRequestResponse } from 'fastify';
import type { Harness } from './harness.ts';

export interface CallInput {
  readonly params?: Readonly<Record<string, string | number>>;
  readonly query?: Readonly<Record<string, string | number>>;
  readonly body?: unknown;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Calls a route of the contract's table by name, as a seeded person. */
export async function request(
  harness: Harness,
  person: string,
  name: AnyRouteName,
  input: CallInput = {},
): Promise<LightMyRequestResponse> {
  const route = allRoutes[name];
  const query = new URLSearchParams(
    Object.entries(input.query ?? {}).map(([key, value]) => [key, String(value)]),
  ).toString();
  const url = `${buildPath(route.path, input.params)}${query === '' ? '' : `?${query}`}`;
  return harness.as(person, {
    method: route.method,
    url,
    headers: { ...input.headers },
    ...(input.body === undefined
      ? route.method === 'GET'
        ? {}
        : { payload: {} }
      : { payload: JSON.stringify(input.body) }),
    ...(input.body === undefined
      ? {}
      : { headers: { 'content-type': 'application/json', ...input.headers } }),
  });
}

/**
 * A successful call, its body checked against the route's response schema (the test fails otherwise). Call sites
 * that read fields parse the result with the same route's schema to get its type.
 */
export async function ok(
  harness: Harness,
  person: string,
  name: AnyRouteName,
  input: CallInput = {},
  covered?: Set<AnyRouteName>,
): Promise<unknown> {
  const response = await request(harness, person, name, input);
  if (response.statusCode !== 200) {
    throw new Error(`${name} answered ${response.statusCode}: ${response.body}`);
  }
  covered?.add(name);
  const json: unknown = response.json();
  allRoutes[name].response.parse(json);
  return json;
}

/** The error code of a failed call. */
export function errorCode(response: LightMyRequestResponse): string {
  const body: unknown = response.json();
  if (typeof body === 'object' && body !== null && 'error' in body) {
    const error = body.error;
    if (typeof error === 'object' && error !== null && 'code' in error && typeof error.code === 'string')
      return error.code;
  }
  return `no error body: ${response.body}`;
}
