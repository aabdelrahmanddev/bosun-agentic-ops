import http from 'node:http';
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
  let poll: NodeJS.Timeout | undefined;
  let app: Awaited<ReturnType<typeof buildServer>> | undefined;
  let health: http.Server | undefined;
  if (role === 'all' || role === 'worker') {
    const every = Number(process.env.WORKER_POLL_MS ?? 500);
    poll = setInterval(() => p.engine.kick(), every);
    poll.unref();
    console.log(`[worker] ${p.engine.workerId} polling every ${every} ms`);
    // Queue age as a CloudWatch Embedded Metric Format line: the awslogs driver ships it, CloudWatch extracts the
    // metric, and the stack alarms on it (a backlog with idle CPU is invisible to the CPU alarm).
    if (role === 'worker') {
      const metrics = setInterval(() => {
        p.engine
          .queueStats()
          .then((s) =>
            console.log(
              JSON.stringify({
                _aws: {
                  Timestamp: Date.now(),
                  CloudWatchMetrics: [
                    {
                      Namespace: 'AgenticPlatform',
                      Dimensions: [['Stage']],
                      Metrics: [
                        { Name: 'QueueAgeSeconds', Unit: 'Seconds' },
                        { Name: 'QueueDepth', Unit: 'Count' },
                      ],
                    },
                  ],
                },
                Stage: process.env.STAGE ?? 'local',
                QueueAgeSeconds: s.oldestAgeSeconds,
                QueueDepth: s.depth,
              }),
            ),
          )
          .catch((e) => console.error('[worker] queue stats failed', e));
      }, 60_000);
      metrics.unref();
    }
  }
  if (role === 'all' || role === 'api') {
    const here = path.dirname(fileURLToPath(import.meta.url));
    app = await buildServer(p, { logger: true, runsWorker: role !== 'api', webDist: process.env.WEB_DIST ?? path.resolve(here, '../../web/dist') });
    await app.listen({ port: Number(process.env.PORT ?? 8080), host: process.env.HOST ?? (p.config.authMode === 'dev' ? '127.0.0.1' : '0.0.0.0') });
  } else {
    // Worker-only process: a loopback liveness endpoint for the container health check (same probe as the API image).
    // Healthy while claim queries keep completing; a wedged event loop or a dead DB connection turns it unhealthy.
    const staleMs = Math.max(30_000, 3 * p.config.workerLeaseMs);
    const started = Date.now();
    health = http.createServer((req, res) => {
      const last = p.engine.lastClaimAt || started;
      const ok = req.url === '/healthz' && Date.now() - last < staleMs;
      res.writeHead(ok ? 200 : 503, { 'content-type': 'application/json' }).end(JSON.stringify({ ok }));
    });
    health.listen(Number(process.env.PORT ?? 8080), '127.0.0.1');
  }
  // SIGTERM (ECS stop): stop claiming work and accepting requests, let in-flight work finish, then close the pool.
  // A hard deadline below the ECS stopTimeout guarantees a clean exit instead of SIGKILL mid-write.
  let stopping = false;
  const shutdown = async (signal: string) => {
    if (stopping) return;
    stopping = true;
    // ECS stopTimeout is 60 s for the API and 90 s for the worker (packages/infra): stay below it.
    const deadlineMs = Number(process.env.SHUTDOWN_TIMEOUT_MS ?? (role === 'worker' ? 80_000 : 50_000));
    setTimeout(() => {
      console.error(`[shutdown] ${signal}: deadline of ${deadlineMs} ms reached, exiting`);
      process.exit(1);
    }, deadlineMs).unref();
    if (poll) clearInterval(poll);
    p.engine.stop();
    await app?.close();
    health?.close();
    await p.engine.idle();
    await p.close();
    process.exit(0);
  };
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('SIGINT', () => void shutdown('SIGINT'));
  // Unknown state after an unhandled rejection: log and exit so the orchestrator replaces the task.
  process.on('unhandledRejection', (reason) => {
    console.error('[fatal] unhandled rejection', reason);
    process.exit(1);
  });
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
