import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { LearnService } from './service.ts';

const { owner, security, expert, operator } = PLATFORM_ROLES;

export function learnRoutes(router: Router, learn: LearnService): void {
  router.route('listImprovements', { roles: 'any' }, async ({ auth }) => ({
    proposals: await learn.list(auth),
  }));
  router.route(
    'proposeImprovements',
    { roles: [owner, security, expert, operator] },
    async ({ auth, request, signal }) => {
      const { runId } = allRoutes.proposeImprovements.params.parse(request.params);
      allRoutes.proposeImprovements.body.parse(request.body ?? {});
      return learn.propose(auth, runId, signal);
    },
  );
  router.route(
    'decideImprovement',
    { roles: [owner, security, expert] },
    async ({ auth, request, signal }) => {
      const { proposalId } = allRoutes.decideImprovement.params.parse(request.params);
      const body = allRoutes.decideImprovement.body.parse(request.body);
      return { proposal: await learn.decide(auth, proposalId, body, signal) };
    },
  );
}
