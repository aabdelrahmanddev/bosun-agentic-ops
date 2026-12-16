import { allRoutes, PLATFORM_ROLES } from '@bosun/contracts';
import type { Router } from '../../http/router.ts';
import type { Deployer } from './deployer.ts';
import type { WorkflowsService } from './service.ts';

const { owner, author } = PLATFORM_ROLES;
const AUTHORS = [owner, author];

export function workflowRoutes(router: Router, workflows: WorkflowsService, deployer: Deployer): void {
  router.route('draftWorkflow', { roles: AUTHORS }, async ({ auth, request, signal }) => {
    const { description } = allRoutes.draftWorkflow.body.parse(request.body);
    return workflows.draft(auth, description, signal);
  });
  router.route('listWorkflows', { roles: 'any' }, async ({ auth }) => ({
    workflows: await workflows.list(auth),
  }));
  router.route('createWorkflow', { roles: AUTHORS }, async ({ auth, request }) => {
    const draft = allRoutes.createWorkflow.body.parse(request.body);
    return workflows.create(auth, draft);
  });
  router.route('getWorkflow', { roles: 'any' }, async ({ auth, request }) => {
    const { name } = allRoutes.getWorkflow.params.parse(request.params);
    return workflows.get(auth, name);
  });
  router.route('getWorkflowVersion', { roles: 'any' }, async ({ auth, request }) => {
    const { name, version } = allRoutes.getWorkflowVersion.params.parse(request.params);
    return workflows.getVersion(auth, name, version);
  });
  router.route('updateWorkflowVersion', { roles: AUTHORS }, async ({ auth, request }) => {
    const { name, version } = allRoutes.updateWorkflowVersion.params.parse(request.params);
    const draft = allRoutes.updateWorkflowVersion.body.parse(request.body);
    return workflows.update(auth, name, version, draft);
  });
  router.route('getWorkflowVersionIssues', { roles: 'any' }, async ({ auth, request }) => {
    const { name, version } = allRoutes.getWorkflowVersionIssues.params.parse(request.params);
    return { issues: await workflows.issues(auth, name, version) };
  });
  router.route('compileWorkflowVersion', { roles: AUTHORS }, async ({ auth, request, signal }) => {
    const { name, version } = allRoutes.compileWorkflowVersion.params.parse(request.params);
    allRoutes.compileWorkflowVersion.body.parse(request.body ?? {});
    return workflows.compile(auth, name, version, signal);
  });
  router.route('getBundle', { roles: 'any' }, async ({ auth, request }) => {
    const { name, version } = allRoutes.getBundle.params.parse(request.params);
    return { bundle: await workflows.bundle(auth, name, version) };
  });
  router.route('listEvaluations', { roles: 'any' }, async ({ auth, request }) => {
    const { name, version } = allRoutes.listEvaluations.params.parse(request.params);
    return { evaluations: await workflows.evaluations(auth, name, version) };
  });
  router.route('startEvaluation', { roles: AUTHORS }, async ({ auth, request, signal }) => {
    const { name, version } = allRoutes.startEvaluation.params.parse(request.params);
    allRoutes.startEvaluation.body.parse(request.body ?? {});
    return { evaluation: await workflows.evaluate(auth, name, version, signal) };
  });
  router.route('promoteWorkflowVersion', { roles: AUTHORS }, async ({ auth, request, signal }) => {
    const { name, version } = allRoutes.promoteWorkflowVersion.params.parse(request.params);
    const { to } = allRoutes.promoteWorkflowVersion.body.parse(request.body);
    return { version: await deployer.promote(auth, name, version, to, signal) };
  });
  router.route('rollbackWorkflow', { roles: AUTHORS }, async ({ auth, request, signal }) => {
    const { name } = allRoutes.rollbackWorkflow.params.parse(request.params);
    const { environment } = allRoutes.rollbackWorkflow.body.parse(request.body);
    return { workflow: await deployer.rollback(auth, name, environment, signal) };
  });
  router.route('getWorkflowTrigger', { roles: 'any' }, async ({ auth, request }) => {
    const { name } = allRoutes.getWorkflowTrigger.params.parse(request.params);
    const { environment } = allRoutes.getWorkflowTrigger.query.parse(request.query);
    return workflows.trigger(auth, name, environment);
  });
  router.route('createWorkflowHook', { roles: AUTHORS }, async ({ auth, request, signal }) => {
    const { name } = allRoutes.createWorkflowHook.params.parse(request.params);
    const { environment } = allRoutes.createWorkflowHook.body.parse(request.body);
    return workflows.createHook(auth, name, environment, signal);
  });
}
