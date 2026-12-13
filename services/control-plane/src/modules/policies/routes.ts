import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { CustomPolicyService } from './custom.ts';
import type { PoliciesService } from './service.ts';

const { owner, security } = PLATFORM_ROLES;
const GOVERNORS = [owner, security];

export function policyRoutes(router: Router, policies: PoliciesService, custom: CustomPolicyService): void {
  router.route('listPolicies', { roles: 'any' }, async ({ auth, request }) => {
    const { kind } = allRoutes.listPolicies.query.parse(request.query);
    return { policies: await policies.list(auth, kind) };
  });
  router.route('listPolicyVariants', { roles: 'any' }, ({ auth }) => policies.variants(auth));
  router.route('getVariantReport', { roles: 'any' }, async ({ auth, request, signal }) => {
    const { variantId } = allRoutes.getVariantReport.params.parse(request.params);
    return policies.variantReport(auth, variantId, signal);
  });
  router.route('selectPolicyVariant', { roles: GOVERNORS }, async ({ auth, request, signal }) => {
    const body = allRoutes.selectPolicyVariant.body.parse(request.body);
    return policies.select(auth, body, signal);
  });
  router.route('getEnforcementMode', { roles: 'any' }, async ({ auth, signal }) => ({
    environments: await policies.enforcement(auth, signal),
  }));
  router.route('setEnforcementMode', { roles: GOVERNORS }, async ({ auth, request, signal }) => {
    const body = allRoutes.setEnforcementMode.body.parse(request.body);
    return policies.setEnforcement(auth, body, signal);
  });
  router.route('listDecisions', { roles: 'any' }, async ({ auth, request }) => {
    const query = allRoutes.listDecisions.query.parse(request.query);
    return policies.decisions(auth, query);
  });
  router.route('draftCustomPolicy', { roles: GOVERNORS }, async ({ auth, request, signal }) => {
    const body = allRoutes.draftCustomPolicy.body.parse(request.body);
    return custom.draft(auth, body, signal);
  });
  router.route('getCustomPolicy', { roles: 'any' }, async ({ auth, request }) => {
    const { pipelineId } = allRoutes.getCustomPolicy.params.parse(request.params);
    return { pipeline: await custom.get(auth, pipelineId) };
  });
  router.route('confirmCustomPolicy', { roles: GOVERNORS }, async ({ auth, request, signal }) => {
    const { pipelineId } = allRoutes.confirmCustomPolicy.params.parse(request.params);
    const body = allRoutes.confirmCustomPolicy.body.parse(request.body ?? {});
    return custom.confirm(auth, pipelineId, body, signal);
  });
  router.route('setPolicyActivation', { roles: GOVERNORS }, async ({ auth, request, signal }) => {
    const { policyId } = allRoutes.setPolicyActivation.params.parse(request.params);
    const body = allRoutes.setPolicyActivation.body.parse(request.body);
    return { policy: await custom.setActivation(auth, policyId, body, signal) };
  });
}
