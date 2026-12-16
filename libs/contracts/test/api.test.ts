import { describe, expect, it } from 'vitest';
import {
  buildPath,
  type RouteDefinition,
  routes,
  StartRunRequestSchema,
  WEBHOOK,
  WorkflowDraftSchema,
} from '../src/index.ts';
import { manifestDiscrepancySpec, RUN_ID } from './fixtures.ts';

const table: [string, RouteDefinition][] = Object.entries(routes);

const pathParameters = (path: string) => [...path.matchAll(/:([A-Za-z]+)/g)].map((match) => match[1]);

describe('routes', () => {
  it('has no two routes with the same method and path', () => {
    const keys = table.map(([, route]) => `${route.method} ${route.path}`);

    expect(new Set(keys).size).toBe(keys.length);
  });

  it('covers every journey of the product', () => {
    expect(new Set(table.map(([, route]) => route.journey))).toEqual(
      new Set([
        'session',
        'connect',
        'understand',
        'describe',
        'agents',
        'govern',
        'run',
        'approvals',
        'learn',
      ]),
    );
  });

  it.each(table)('%s declares exactly the parameters its path uses', (_name, route) => {
    const declared = Object.keys(route.params?.shape ?? {}).sort();

    expect(declared).toEqual(pathParameters(route.path).sort());
  });

  it.each(table)('%s takes a body only if it changes something', (_name, route) => {
    expect(route.body !== undefined).toBe(route.method !== 'GET');
  });

  it('never takes the tenant from a path, a query or a body', () => {
    for (const [, route] of table) {
      const body =
        route.body !== undefined && 'shape' in route.body ? Object.keys(Object(route.body.shape)) : [];
      const names = [
        ...Object.keys(route.params?.shape ?? {}),
        ...Object.keys(route.query?.shape ?? {}),
        ...body,
      ];

      expect(names.filter((name) => /^tenant/i.test(name))).toEqual([]);
      expect(route.path).not.toMatch(/tenant/i);
    }
  });

  it('coerces and defaults query-string numbers', () => {
    expect(routes.listRunEvents.query.parse({})).toEqual({ after: -1, limit: 200 });
    expect(routes.listRunEvents.query.parse({ after: '41', limit: '50' })).toEqual({ after: 41, limit: 50 });
    expect(routes.listRunEvents.query.safeParse({ limit: '0' }).success).toBe(false);
    expect(
      routes.getWorkflowVersion.params.parse({ name: 'manifest-discrepancy', version: '7' }).version,
    ).toBe(7);
    expect(
      routes.getWorkflowVersion.params.safeParse({ name: 'manifest-discrepancy', version: '0' }).success,
    ).toBe(false);
  });

  it('rejects a run id of the wrong form in a path', () => {
    expect(routes.getRun.params.safeParse({ runId: 'HF-SEA-10023' }).success).toBe(false);
    expect(routes.getRun.params.safeParse({ runId: RUN_ID }).success).toBe(true);
  });
});

describe('request schemas', () => {
  it('accepts a draft: a spec with the text of its SOPs', () => {
    const draft = WorkflowDraftSchema.parse({
      spec: manifestDiscrepancySpec,
      sops: { 'sops/manifest-extractor.md': '# Manifest extractor\n\nYou MUST return every container.' },
    });

    expect(draft.spec.steps).toHaveLength(8);
  });

  it('reports where a draft’s spec is wrong', () => {
    const result = WorkflowDraftSchema.safeParse({
      spec: { ...manifestDiscrepancySpec, persona: '' },
      sops: {},
    });

    expect(result.error?.issues[0]?.path).toEqual(['spec', 'persona']);
  });

  it('starts a run on the live version unless one is named', () => {
    const request = StartRunRequestSchema.parse({
      environment: 'test',
      workflow: 'manifest-discrepancy',
      input: {},
    });

    expect(request.version).toBeUndefined();
    expect(
      StartRunRequestSchema.safeParse({ environment: 'staging', workflow: 'x', input: {} }).success,
    ).toBe(false);
  });
});

describe('buildPath', () => {
  it('fills the parameters of a route path', () => {
    expect(buildPath(routes.getWorkflowVersion.path, { name: 'manifest-discrepancy', version: 7 })).toBe(
      '/api/workflows/manifest-discrepancy/versions/7',
    );
    expect(buildPath(routes.me.path)).toBe('/api/me');
    expect(buildPath(WEBHOOK.path, { hookId: 'a/b' })).toBe('/hooks/a%2Fb');
  });

  it('refuses to build a path with a parameter missing', () => {
    expect(() => buildPath(routes.getRun.path)).toThrow(/runId/);
  });
});
