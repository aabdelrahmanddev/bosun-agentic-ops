import type { FastifyBaseLogger } from 'fastify';
import type { Deps } from './deps.ts';
import { ApprovalsService } from './modules/approvals/service.ts';
import { ConnectionsService } from './modules/connections/service.ts';
import { ContextService } from './modules/context/service.ts';
import { LearnService } from './modules/learn/service.ts';
import { OntologyService } from './modules/ontology/service.ts';
import { OperatorRequestsService } from './modules/operator/service.ts';
import { CustomPolicyService } from './modules/policies/custom.ts';
import { Pack } from './modules/policies/pack.ts';
import { PoliciesService } from './modules/policies/service.ts';
import { OutboxRelay } from './modules/runs/outbox.ts';
import { RunProjector } from './modules/runs/projector.ts';
import { RunsService } from './modules/runs/service.ts';
import { DEFAULT_STREAM_TIMING, type StreamTiming } from './modules/runs/stream.ts';
import { SessionService } from './modules/session/service.ts';
import { Deployer } from './modules/workflows/deployer.ts';
import { WorkflowsService } from './modules/workflows/service.ts';
import { SopLibrary } from './modules/workflows/sops.ts';

/** The modules of the service, wired once. Routes and background workers use the same instances. */
export interface Services {
  readonly session: SessionService;
  readonly connections: ConnectionsService;
  readonly ontology: OntologyService;
  readonly context: ContextService;
  readonly policies: PoliciesService;
  readonly customPolicies: CustomPolicyService;
  readonly workflows: WorkflowsService;
  readonly deployer: Deployer;
  readonly relay: OutboxRelay;
  readonly runs: RunsService;
  readonly projector: RunProjector;
  readonly approvals: ApprovalsService;
  readonly operators: OperatorRequestsService;
  readonly learn: LearnService;
  readonly streamTiming: StreamTiming;
}

export function createServices(
  deps: Deps,
  log: FastifyBaseLogger,
  streamTiming: StreamTiming = DEFAULT_STREAM_TIMING,
): Services {
  const pack = new Pack(deps.settings.assets.pack);
  const policies = new PoliciesService(deps, pack);
  const customPolicies = new CustomPolicyService(deps, policies);
  const relay = new OutboxRelay(deps, log);
  return {
    session: new SessionService(deps),
    connections: new ConnectionsService(deps),
    ontology: new OntologyService(deps),
    context: new ContextService(deps),
    policies,
    customPolicies,
    workflows: new WorkflowsService(deps, new SopLibrary(deps.settings.assets.sops), policies),
    deployer: new Deployer(deps, policies),
    relay,
    runs: new RunsService(deps, relay),
    projector: new RunProjector(deps, log),
    approvals: new ApprovalsService(deps, relay, log),
    operators: new OperatorRequestsService(deps, relay, log),
    learn: new LearnService(deps, customPolicies),
    streamTiming,
  };
}
