import { allRoutes } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { ContextService } from './service.ts';

export function contextRoutes(router: Router, context: ContextService): void {
  router.route('listPersonas', { roles: 'any' }, async ({ auth }) => ({
    personas: await context.personas(auth),
  }));
  router.route('queryContext', { roles: 'any' }, async ({ auth, request, signal }) => {
    const body = allRoutes.queryContext.body.parse(request.body);
    return context.query(auth, body, signal);
  });
}
