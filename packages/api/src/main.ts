import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildServer } from './http/server';
import { createPlatform } from './platform';
import { seedDemo } from './seed/demo';

/**
 * Process entry point. ROLE=api serves HTTP; ROLE=worker only advances workflow runs; ROLE=all (default, local
 * development) does both. In AWS the API and the worker are separate ECS services scaled independently.
 */
async function main() {
  const role = process.env.ROLE ?? 'all';
  const p = await createPlatform();
  if (process.env.SEED_DEMO !== 'false' && p.config.authMode === 'dev') {
    const seed = await seedDemo(p);
    console.log('[seed] demo tenants ready:');
    for (const t of [seed.hanse, seed.northwind]) {
      for (const [k, e] of Object.entries(t.endpoints)) console.log(`  ${t.slug} ${k} endpoint ${e.url} (signing secret ${e.signingSecret.slice(0, 10)}…)`);
    }
  }
  if (role === 'all' || role === 'worker') {
    const every = Number(process.env.WORKER_POLL_MS ?? 500);
    setInterval(() => p.engine.kick(), every).unref();
    console.log(`[worker] ${p.engine.workerId} polling every ${every} ms`);
  }
  if (role === 'all' || role === 'api') {
    const here = path.dirname(fileURLToPath(import.meta.url));
    const app = await buildServer(p, { logger: true, webDist: process.env.WEB_DIST ?? path.resolve(here, '../../web/dist') });
    await app.listen({ port: Number(process.env.PORT ?? 8080), host: process.env.HOST ?? (p.config.authMode === 'dev' ? '127.0.0.1' : '0.0.0.0') });
  } else {
    // keep the worker process alive
    setInterval(() => undefined, 1 << 30);
  }
  const shutdown = async () => {
    await p.engine.idle();
    await p.close();
    process.exit(0);
  };
  process.on('SIGTERM', shutdown);
  process.on('SIGINT', shutdown);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
