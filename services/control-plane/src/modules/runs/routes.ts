import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { RunsService } from './service.ts';
import { type StreamTiming, streamRunEvents } from './stream.ts';

const { owner, author, operator, security } = PLATFORM_ROLES;

export function runRoutes(router: Router, runs: RunsService, timing: StreamTiming): void {
  router.route(
    'startRun',
    { roles: [owner, author, operator] },
    async ({ auth, request, traceId, signal }) => {
      const body = allRoutes.startRun.body.parse(request.body);
      return { run: await runs.start(auth, body, traceId, signal) };
    },
  );
  router.route('listRuns', { roles: 'any' }, async ({ auth, request }) => {
    const query = allRoutes.listRuns.query.parse(request.query);
    return runs.list(auth, query);
  });
  router.route('getRun', { roles: 'any' }, async ({ auth, request }) => {
    const { runId } = allRoutes.getRun.params.parse(request.params);
    return runs.get(auth, runId);
  });
  router.route(
    'listRunEvents',
    {
      roles: 'any',
      stream: async (context) => {
        const { runId } = allRoutes.listRunEvents.params.parse(context.request.params);
        const query = allRoutes.listRunEvents.query.parse(context.request.query);
        await streamRunEvents(context, runs, context.auth.tenant.tenantId, runId, query, timing);
      },
    },
    async ({ auth, request }) => {
      const { runId } = allRoutes.listRunEvents.params.parse(request.params);
      const { after, limit } = allRoutes.listRunEvents.query.parse(request.query);
      return runs.events(auth.tenant.tenantId, runId, after, limit);
    },
  );
  router.route('cancelRun', { roles: [owner, operator] }, async ({ auth, request, signal }) => {
    const { runId } = allRoutes.cancelRun.params.parse(request.params);
    const { reason } = allRoutes.cancelRun.body.parse(request.body);
    return { run: await runs.cancel(auth, runId, reason, signal) };
  });
  router.route('getRunTrace', { roles: 'any' }, async ({ auth, request }) => {
    const { runId } = allRoutes.getRunTrace.params.parse(request.params);
    return runs.trace(auth, runId);
  });
  router.route('getRunCost', { roles: 'any' }, async ({ auth, request }) => {
    const { runId } = allRoutes.getRunCost.params.parse(request.params);
    return runs.cost(auth, runId);
  });
  router.route(
    'verifyRunAudit',
    { roles: [owner, security, operator] },
    async ({ auth, request, signal }) => {
      const { runId } = allRoutes.verifyRunAudit.params.parse(request.params);
      return runs.verifyAudit(auth, runId, signal);
    },
  );
}
