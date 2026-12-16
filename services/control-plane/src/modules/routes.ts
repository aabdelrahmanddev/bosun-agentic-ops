import type { FastifyInstance } from 'fastify';
import type { Deps } from '../deps.ts';
import type { Router } from '../http/router.ts';
import type { Services } from '../services.ts';
import { approvalRoutes } from './approvals/routes.ts';
import { connectionRoutes } from './connections/routes.ts';
import { contextRoutes } from './context/routes.ts';
import { learnRoutes } from './learn/routes.ts';
import { ontologyRoutes } from './ontology/routes.ts';
import { operatorRoutes } from './operator/routes.ts';
import { policyRoutes } from './policies/routes.ts';
import { runRoutes } from './runs/routes.ts';
import { registerWebhook } from './runs/webhook.ts';
import { sessionRoutes } from './session/routes.ts';
import { workflowRoutes } from './workflows/routes.ts';

/** Every route of the contract's table, and the signed webhook outside `/api`. */
export function registerRoutes(app: FastifyInstance, router: Router, services: Services, deps: Deps): void {
  sessionRoutes(router, services.session);
  connectionRoutes(router, services.connections);
  ontologyRoutes(router, services.ontology);
  contextRoutes(router, services.context);
  workflowRoutes(router, services.workflows, services.deployer);
  policyRoutes(router, services.policies, services.customPolicies);
  runRoutes(router, services.runs, services.streamTiming);
  approvalRoutes(router, services.approvals);
  operatorRoutes(router, services.operators);
  learnRoutes(router, services.learn);
  registerWebhook(app, deps, services.runs);
}
