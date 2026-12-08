import type { FastifyInstance } from 'fastify';
import { buildServer, signWebhook } from '../src/http/server';
import { createTestPlatform, type Platform } from '../src/platform';
import { seedDemo, type DemoSeed } from '../src/seed/demo';
import type { TestClock } from '../src/services/infra';

export interface Ctx {
  p: Platform;
  seed: DemoSeed;
  app: FastifyInstance;
  clock: TestClock;
  token(tenant: 'hanse' | 'northwind', user: string): Promise<string>;
  api<T = any>(token: string, method: string, url: string, body?: unknown, headers?: Record<string, string>): Promise<{ status: number; body: T; headers: Record<string, unknown> }>;
  as<T = any>(tenant: 'hanse' | 'northwind', user: string, method: string, url: string, body?: unknown): Promise<{ status: number; body: T }>;
  hook(endpoint: { url: string; signingSecret: string }, payload: unknown, opts?: { secret?: string; timestamp?: number }): Promise<{ status: number; body: any }>;
  drain(): Promise<void>;
  sandbox(tenant: 'hanse' | 'northwind', conn: string): ReturnType<Platform['sandbox']['snapshot']>;
  principal(tenant: 'hanse' | 'northwind', user: string): ReturnType<Platform['tenants']['loadPrincipal']>;
}

export async function setup(): Promise<Ctx> {
  const p = await createTestPlatform();
  const seed = await seedDemo(p);
  const app = await buildServer(p);
  const clock = p.clock as TestClock;
  const ctx: Ctx = {
    p,
    seed,
    app,
    clock,
    async token(tenant, user) {
      // issued per call: tests move the clock forward by days, past the 12 h token lifetime
      return p.auth.issue(seed[tenant].users[user], seed[tenant].tenantId);
    },
    async api(token, method, url, body, headers = {}) {
      const res = await app.inject({ method: method as any, url, payload: body as any, headers: { authorization: `Bearer ${token}`, ...headers } });
      let parsed: any = res.body;
      try {
        parsed = res.json();
      } catch {
        /* non-JSON */
      }
      return { status: res.statusCode, body: parsed, headers: res.headers };
    },
    async as(tenant, user, method, url, body) {
      return ctx.api(await ctx.token(tenant, user), method, url, body);
    },
    async hook(endpoint, payload, opts = {}) {
      const raw = JSON.stringify(payload);
      const ts = opts.timestamp ?? Math.floor(clock.now().getTime() / 1000);
      const url = new URL(endpoint.url).pathname;
      const res = await app.inject({
        method: 'POST',
        url,
        payload: raw,
        headers: { 'content-type': 'application/json', 'x-timestamp': String(ts), 'x-signature': signWebhook(opts.secret ?? endpoint.signingSecret, ts, raw) },
      });
      return { status: res.statusCode, body: res.json() };
    },
    async drain() {
      await p.engine.idle();
      await p.engine.drain();
    },
    sandbox(tenant, conn) {
      return p.sandbox.snapshot(seed[tenant].accounts[conn]);
    },
    principal(tenant, user) {
      return p.tenants.loadPrincipal(seed[tenant].users[user], seed[tenant].tenantId);
    },
  };
  return ctx;
}
