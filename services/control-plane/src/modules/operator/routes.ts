import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { OperatorRequestsService } from './service.ts';

const { owner, operator } = PLATFORM_ROLES;

/** Operator requests: only the tenant's operators and owners see or answer them (the service checks it again). */
export function operatorRoutes(router: Router, operators: OperatorRequestsService): void {
  router.route('listOperatorRequests', { roles: [owner, operator] }, async ({ auth, request }) => {
    const { state, runId } = allRoutes.listOperatorRequests.query.parse(request.query);
    return { requests: await operators.list(auth, { state, runId }) };
  });
  router.route('getOperatorRequest', { roles: [owner, operator] }, async ({ auth, request }) => {
    const { requestId } = allRoutes.getOperatorRequest.params.parse(request.params);
    return operators.get(auth, requestId);
  });
  router.route('decideOperatorRequest', { roles: [owner, operator] }, async ({ auth, request, signal }) => {
    const { requestId } = allRoutes.decideOperatorRequest.params.parse(request.params);
    const body = allRoutes.decideOperatorRequest.body.parse(request.body);
    return operators.decide(auth, requestId, body, signal);
  });
}
