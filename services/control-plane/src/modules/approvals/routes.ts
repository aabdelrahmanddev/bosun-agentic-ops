import { allRoutes } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { ApprovalsService } from './service.ts';

export function approvalRoutes(router: Router, approvals: ApprovalsService): void {
  router.route('listApprovals', { roles: 'any' }, async ({ auth, request }) => {
    const { state } = allRoutes.listApprovals.query.parse(request.query);
    return { approvals: await approvals.inbox(auth, state) };
  });
  router.route('getApproval', { roles: 'any' }, async ({ auth, request }) => {
    const { approvalId } = allRoutes.getApproval.params.parse(request.params);
    return approvals.get(auth, approvalId);
  });
  router.route('getApprovalEvidence', { roles: 'any' }, async ({ auth, request, signal }) => {
    const { approvalId } = allRoutes.getApprovalEvidence.params.parse(request.params);
    return { evidence: await approvals.evidence(auth, approvalId, signal) };
  });
  // Any member may post; eligibility (role, limit, separation of duties) is decided per request in the service.
  router.route('decideApproval', { roles: 'any' }, async ({ auth, request, signal }) => {
    const { approvalId } = allRoutes.decideApproval.params.parse(request.params);
    const body = allRoutes.decideApproval.body.parse(request.body);
    return approvals.decide(auth, approvalId, body, signal);
  });
}
