import { allRoutes } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { SessionService } from './service.ts';

export function sessionRoutes(router: Router, session: SessionService): void {
  router.route('me', { roles: 'any' }, ({ auth }) => session.me(auth));
  router.route('resolveUsers', { roles: 'any' }, async ({ auth, request }) => {
    const { ids } = allRoutes.resolveUsers.query.parse(request.query);
    return { users: await session.resolveUsers(auth, ids) };
  });
}
