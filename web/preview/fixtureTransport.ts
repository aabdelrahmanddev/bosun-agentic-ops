import {
  type Connection,
  type CustomPolicyPipeline,
  DEMO_TOOL_CATALOGUE,
  type EvaluationResult,
  type ImprovementProposal,
  type McpToolName,
  type OntologyElement,
  type OntologyVersion,
  PlatformError,
  type PolicyRecord,
  type RouteName,
  type RouteResponse,
  type RunEvent,
  RunIdSchema,
  routes,
  type Workflow,
  type WorkflowDraft,
  WorkflowSchema,
  type WorkflowVersion,
  WorkflowVersionSchema,
} from '@bosun/contracts';
import type { Transport, TransportRequest, TransportResponse } from '../src/api/transport.ts';
import {
  approvalId,
  connectionId,
  DAY,
  HOUR,
  iso,
  membership,
  runId,
  tenant,
  USERS,
} from './fixtures/base.ts';
import {
  BOOKING,
  connections,
  contextAnswer,
  newConnection,
  ontologyElements,
  ontologyVersion,
} from './fixtures/context.ts';
import {
  baselinePolicies,
  CUSTOM_POLICY_TEXT,
  customPolicy,
  improvements,
  PIPELINE_MS,
  pipeline,
  selection,
  variantPolicy,
  variants,
} from './fixtures/policies.ts';
import {
  approvalRequest,
  auditVerification,
  decisionRecords,
  isFinal,
  releasedEvents,
  runCost,
  runSteps,
  runSummary,
  runTrace,
  type ScriptedRun,
} from './fixtures/run.ts';
import {
  bundleHashOf,
  evaluation,
  releaseBundle,
  specHashOf,
  validateDraft,
  workflowDraft,
} from './fixtures/workflow.ts';

export interface FixtureOptions {
  /** The clock. A test passes its own. */
  now?: () => number;
  /** Milliseconds between two events of a scripted run. */
  tickMs?: number;
  /** How long each answer takes, so that loading states can be seen. */
  latencyMs?: number;
}

type Handler<Name extends RouteName> = (
  request: TransportRequest,
) => RouteResponse<Name> | Promise<RouteResponse<Name>>;
type Handlers = { [Name in RouteName]: Handler<Name> };

interface StoredVersion {
  version: WorkflowVersion;
  draft: WorkflowDraft;
}

interface StoredPipeline {
  sentence: string;
  tools: readonly McpToolName[];
  createdAt: number;
  confirmed: boolean;
}

/** How long a new connection waits for the provider's consent, and an evaluation runs, in the preview. */
const CONSENT_MS = 5000;
const EVALUATION_MS = 6000;

const notFound = (what: string) =>
  new PlatformError('not_found', `${what} does not exist in the preview data.`);

function wait(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, ms);
    if (signal.aborted) {
      abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
    }
  });
}

/**
 * The preview's stand-in for the API (D-015): an in-memory Hanse Freight workspace that answers every route
 * of the contract with data built through the contract's schemas. It keeps state, so that a click has a
 * visible effect, and it replays one run on a clock. It is test data: no model, no gateway, no ledger.
 */
export function createFixtureTransport(options: FixtureOptions = {}): Transport {
  const now = options.now ?? Date.now;
  const tickMs = options.tickMs ?? 1300;
  const latencyMs = options.latencyMs ?? 180;
  const born = now();

  // --- State ---------------------------------------------------------------------------------------

  const baseConnections = connections(born);
  const madeConnections: {
    id: ReturnType<typeof connectionId>;
    connector: string;
    name: string;
    at: number;
  }[] = [];

  let elements: OntologyElement[] = ontologyElements(born);
  const approvedCount = () => elements.filter((element) => element.review.state === 'approved').length;
  let versions: OntologyVersion[] = [
    ontologyVersion(born, 12, { test: true, prod: true }, approvedCount()),
    ontologyVersion(born, 11, { test: true, prod: true }, approvedCount() - 1),
  ];

  const workflows = new Map<string, { workflow: Workflow; versions: StoredVersion[] }>();
  const evaluations = new Map<string, { startedAt: number }[]>();

  let selectedVariant = 'variant_run_fee_limit_50000';
  let selectedAt = born - DAY;
  let selectedBy: string = USERS.sam;
  const pipelines = new Map<string, StoredPipeline>();

  const runs: ScriptedRun[] = [];
  let proposals: ImprovementProposal[] = [];

  /** Yesterday's run of the same workflow, already approved and completed: what the Learn stage shows first. */
  const yesterday: ScriptedRun = {
    runId: runId(104),
    approvalId: approvalId(104),
    startedAt: born - 26 * HOUR,
    initiator: 'hook-tms-manifest',
    tick: 4000,
    decision: {
      verdict: 'approve',
      at: born - 26 * HOUR + 9 * 60_000,
      by: USERS.carla,
      reason: 'Three containers, three fees. Matches the weighbridge readings.',
    },
  };
  runs.push(yesterday);
  proposals = improvements(born, yesterday.runId);

  // --- Helpers -------------------------------------------------------------------------------------

  const eventsOf = (run: ScriptedRun) => releasedEvents(run, now());

  const findRun = (request: TransportRequest) => {
    const id = RunIdSchema.parse(request.params.runId);
    const run = runs.find((candidate) => candidate.runId === id);
    if (run === undefined) {
      throw notFound('This run');
    }
    return run;
  };

  const allConnections = (): Connection[] => [
    ...baseConnections,
    ...madeConnections.map((made) =>
      newConnection(made.at, made.id, made.connector, made.name, now() - made.at >= CONSENT_MS),
    ),
  ];

  const storedVersion = (request: TransportRequest): StoredVersion => {
    const { name, version } = routes.getWorkflowVersion.params.parse(request.params);
    const stored = workflows.get(name)?.versions.find((candidate) => candidate.version.version === version);
    if (stored === undefined) {
      throw notFound(`Version ${version} of ${name}`);
    }
    return stored;
  };

  const saveVersion = async (draft: WorkflowDraft, replace?: StoredVersion) => {
    const { name, description } = draft.spec.metadata;
    const entry = workflows.get(name);
    const number = replace?.version.version ?? (entry?.workflow.latestVersion ?? 0) + 1;
    const version = WorkflowVersionSchema.parse({
      tenantId: 'hanse',
      ref: `${name}@${number}`,
      name,
      version: number,
      stage: 'draft',
      specHash: await specHashOf(draft),
      ontologyVersion: draft.spec.ontology,
      createdBy: USERS.carla,
      createdAt: iso(now()),
    });
    const stored = {
      version,
      draft: { ...draft, spec: { ...draft.spec, metadata: { ...draft.spec.metadata, version: number } } },
    };
    const others = (entry?.versions ?? []).filter((candidate) => candidate.version.version !== number);
    workflows.set(name, {
      workflow: WorkflowSchema.parse({
        tenantId: 'hanse',
        name,
        ...(description === undefined ? {} : { description }),
        latestVersion: number,
        live: entry?.workflow.live ?? {},
        updatedAt: iso(now()),
      }),
      versions: [stored, ...others],
    });
    return stored;
  };

  const pipelineOf = (id: string): CustomPolicyPipeline => {
    const stored = pipelines.get(id);
    if (stored === undefined) {
      throw notFound('This rule');
    }
    return pipeline(stored.sentence, stored.tools, stored.createdAt, now(), stored.confirmed);
  };

  const policies = (): PolicyRecord[] => [
    ...[...pipelines.values()]
      .filter((stored) => stored.confirmed)
      .map((stored) =>
        customPolicy(stored.createdAt + PIPELINE_MS, stored.sentence, CUSTOM_POLICY_TEXT, stored.tools),
      ),
    variantPolicy(selectedAt, selectedVariant),
    ...baselinePolicies(born),
  ];

  const evaluationsOf = (ref: string): EvaluationResult[] =>
    (evaluations.get(ref) ?? []).map((entry) =>
      evaluation(ref, entry.startedAt, now() - entry.startedAt >= EVALUATION_MS ? 'passed' : 'running'),
    );

  const approvalDetail = (request: TransportRequest) => {
    const { approvalId: id } = routes.getApproval.params.parse(request.params);
    const run = runs.find((candidate) => candidate.approvalId === id);
    const found = run === undefined ? undefined : approvalRequest(run, eventsOf(run));
    if (run === undefined || found === undefined) {
      throw notFound('This approval request');
    }
    return { run, ...found };
  };

  // The workspace starts with the demo workflow live in test.
  const seeded = (async () => {
    const draft = workflowDraft(1, true);
    const stored = await saveVersion(draft);
    const entry = workflows.get(stored.version.name);
    if (entry === undefined) {
      return;
    }
    stored.version = WorkflowVersionSchema.parse({
      ...stored.version,
      stage: 'test',
      bundleHash: await bundleHashOf(stored.draft),
      createdBy: USERS.ben,
      createdAt: iso(born - 2 * DAY),
      promotedBy: USERS.ben,
      promotedAt: iso(born - 2 * DAY + HOUR),
    });
    entry.workflow = WorkflowSchema.parse({
      ...entry.workflow,
      live: { test: 1 },
      updatedAt: iso(born - 2 * DAY + HOUR),
    });
    evaluations.set(stored.version.ref, [{ startedAt: born - 2 * DAY + 20 * 60_000 }]);
  })();

  // --- Routes --------------------------------------------------------------------------------------

  const handlers: Handlers = {
    me: () => ({ tenant: tenant(born), membership, environments: ['test', 'prod'] }),

    listConnections: (request) => {
      const { environment } = routes.listConnections.query.parse(request.query);
      return {
        connections: allConnections().filter(
          (connection) => environment === undefined || connection.environment === environment,
        ),
      };
    },
    createConnection: (request) => {
      const body = routes.createConnection.body.parse(request.body);
      const id = connectionId(10 + madeConnections.length);
      madeConnections.push({ id, connector: body.connector, name: body.displayName, at: now() });
      return {
        connection: newConnection(now(), id, body.connector, body.displayName, false),
        // The real answer leads to the provider's consent page. The preview stays in the app.
        consentUrl: `${globalThis.location.origin}/connect#consent-preview`,
      };
    },
    testConnection: (request) => {
      const { tool } = routes.testConnection.body.parse(request.body);
      return tool === 'tms___getShipment'
        ? { ok: true, latencyMs: 212, result: BOOKING }
        : { ok: true, latencyMs: 164, result: { items: [] } };
    },
    listTools: () => ({ tools: [...DEMO_TOOL_CATALOGUE] }),

    listOntologyElements: (request) => {
      const { layer, state } = routes.listOntologyElements.query.parse(request.query);
      return {
        elements: elements.filter(
          (element) =>
            (layer === undefined || element.layer === layer) &&
            (state === undefined || element.review.state === state),
        ),
      };
    },
    reviewOntologyElement: (request) => {
      const body = routes.reviewOntologyElement.body.parse(request.body);
      const current = elements.find((element) => element.iri === body.iri);
      if (current === undefined) {
        throw notFound('This element');
      }
      if (current.layer === 'core') {
        throw new PlatformError(
          'forbidden',
          'A core element belongs to the pack and cannot be changed by a tenant.',
        );
      }
      const reviewed = routes.reviewOntologyElement.response.shape.element.parse({
        ...current,
        ...body.edit,
        review: {
          state: body.verdict === 'approve' ? 'approved' : 'rejected',
          reviewedBy: USERS.carla,
          reviewedAt: iso(now()),
        },
      });
      elements = elements.map((element) => (element.iri === body.iri ? reviewed : element));
      return { element: reviewed };
    },
    listOntologyVersions: () => ({ versions }),
    publishOntologyVersion: () => {
      const next = ontologyVersion(
        now() + 13 * DAY,
        (versions[0]?.version ?? 0) + 1,
        { test: false, prod: false },
        approvedCount(),
      );
      const version = { ...next, approvedAt: iso(now()), uploadedAt: { test: iso(now()) } };
      versions = [version, ...versions];
      return { version };
    },
    promoteOntologyVersion: (request) => {
      const { version: number } = routes.promoteOntologyVersion.params.parse(request.params);
      const current = versions.find((candidate) => candidate.version === number);
      if (current === undefined) {
        throw notFound(`Ontology version ${number}`);
      }
      const version = { ...current, uploadedAt: { ...current.uploadedAt, prod: iso(now()) } };
      versions = versions.map((candidate) => (candidate.version === number ? version : candidate));
      return { version };
    },
    queryContext: (request) =>
      contextAnswer(now(), routes.queryContext.body.parse(request.body), membership.persona ?? 'ops-lead'),

    draftWorkflow: () => {
      const draft = workflowDraft(1, false);
      return { draft, issues: validateDraft(draft) };
    },
    listWorkflows: () => ({ workflows: [...workflows.values()].map((entry) => entry.workflow) }),
    createWorkflow: async (request) => {
      const draft = routes.createWorkflow.body.parse(request.body);
      const stored = await saveVersion(draft);
      return { version: stored.version, issues: validateDraft(stored.draft) };
    },
    getWorkflow: (request) => {
      const { name } = routes.getWorkflow.params.parse(request.params);
      const entry = workflows.get(name);
      if (entry === undefined) {
        throw notFound(`The workflow ${name}`);
      }
      return { workflow: entry.workflow, versions: entry.versions.map((stored) => stored.version) };
    },
    getWorkflowVersion: (request) => storedVersion(request),
    updateWorkflowVersion: async (request) => {
      const current = storedVersion(request);
      if (current.version.stage !== 'draft') {
        throw new PlatformError('conflict', 'Only a draft can be changed. Save the change as a new version.');
      }
      const stored = await saveVersion(routes.updateWorkflowVersion.body.parse(request.body), current);
      return { version: stored.version, issues: validateDraft(stored.draft) };
    },
    compileWorkflowVersion: async (request) => {
      const stored = storedVersion(request);
      const issues = validateDraft(stored.draft);
      if (issues.some((issue) => issue.severity === 'error')) {
        return { ok: false, issues };
      }
      const bundleHash = await bundleHashOf(stored.draft);
      stored.version = { ...stored.version, bundleHash };
      return { ok: true, issues, bundleHash };
    },
    promoteWorkflowVersion: (request) => {
      const stored = storedVersion(request);
      const { to } = routes.promoteWorkflowVersion.body.parse(request.body);
      const entry = workflows.get(stored.version.name);
      if (stored.version.bundleHash === undefined || entry === undefined) {
        throw new PlatformError('conflict', 'A version is promoted after it compiled.');
      }
      stored.version = { ...stored.version, stage: to, promotedBy: USERS.carla, promotedAt: iso(now()) };
      entry.workflow = { ...entry.workflow, live: { ...entry.workflow.live, [to]: stored.version.version } };
      return { version: stored.version };
    },
    getBundle: async (request) => {
      const stored = storedVersion(request);
      if (stored.version.bundleHash === undefined) {
        throw notFound('The bundle of a version that has not compiled');
      }
      return { bundle: await releaseBundle(stored.draft, stored.version, elements) };
    },
    listEvaluations: (request) => ({ evaluations: evaluationsOf(storedVersion(request).version.ref) }),
    startEvaluation: (request) => {
      const { ref } = storedVersion(request).version;
      const startedAt = now();
      evaluations.set(ref, [{ startedAt }, ...(evaluations.get(ref) ?? [])]);
      return { evaluation: evaluation(ref, startedAt, 'running') };
    },

    listPolicies: (request) => {
      const { kind } = routes.listPolicies.query.parse(request.query);
      return { policies: policies().filter((policy) => kind === undefined || policy.kind === kind) };
    },
    listPolicyVariants: () => ({
      variants: variants(),
      selections: [selection(selectedAt, selectedVariant, selectedBy)],
    }),
    selectPolicyVariant: (request) => {
      const body = routes.selectPolicyVariant.body.parse(request.body);
      if (!variants().some((variant) => variant.variantId === body.variantId)) {
        throw notFound('This variant');
      }
      selectedVariant = body.variantId;
      selectedAt = now();
      selectedBy = USERS.carla;
      return {
        selection: selection(selectedAt, selectedVariant, selectedBy),
        policy: variantPolicy(selectedAt, selectedVariant),
      };
    },
    draftCustomPolicy: (request) => {
      const body = routes.draftCustomPolicy.body.parse(request.body);
      const createdAt = now();
      pipelines.set(`cpl-${createdAt}`, {
        sentence: body.sentence,
        tools: body.tools,
        createdAt,
        confirmed: false,
      });
      return { pipeline: pipelineOf(`cpl-${createdAt}`) };
    },
    getCustomPolicy: (request) => ({
      pipeline: pipelineOf(routes.getCustomPolicy.params.parse(request.params).pipelineId),
    }),
    confirmCustomPolicy: (request) => {
      const { pipelineId } = routes.confirmCustomPolicy.params.parse(request.params);
      const stored = pipelines.get(pipelineId);
      if (stored === undefined || pipelineOf(pipelineId).state !== 'awaiting_confirmation') {
        throw new PlatformError('conflict', 'This rule is not waiting for a confirmation.');
      }
      stored.confirmed = true;
      return {
        pipeline: pipelineOf(pipelineId),
        policy: customPolicy(
          stored.createdAt + PIPELINE_MS,
          stored.sentence,
          CUSTOM_POLICY_TEXT,
          stored.tools,
        ),
      };
    },
    listDecisions: (request) => {
      const query = routes.listDecisions.query.parse(request.query);
      const decisions = runs
        .filter((run) => query.runId === undefined || run.runId === query.runId)
        .flatMap((run) => decisionRecords(eventsOf(run)))
        .filter(
          (decision) =>
            (query.tool === undefined || decision.tool === query.tool) &&
            (query.effect === undefined || decision.effect === query.effect),
        )
        .reverse();
      return { decisions: decisions.slice(0, query.limit) };
    },

    startRun: (request) => {
      const body = routes.startRun.body.parse(request.body);
      if (workflows.get(body.workflow)?.workflow.live[body.environment] === undefined) {
        throw new PlatformError(
          'conflict',
          `${body.workflow} is not live in ${body.environment}. Promote a version first.`,
        );
      }
      const number = 200 + runs.length;
      const run: ScriptedRun = {
        runId: runId(number),
        approvalId: approvalId(number),
        startedAt: now(),
        initiator: USERS.carla,
        tick: tickMs,
      };
      runs.push(run);
      return { run: runSummary(run, eventsOf(run)) };
    },
    listRuns: (request) => {
      const query = routes.listRuns.query.parse(request.query);
      const summaries = runs
        .map((run) => runSummary(run, eventsOf(run)))
        .filter(
          (run) =>
            (query.environment === undefined || run.environment === query.environment) &&
            (query.status === undefined || run.status === query.status) &&
            (query.workflow === undefined || run.workflow.startsWith(`${query.workflow}@`)),
        )
        .sort((a, b) => b.startedAt.localeCompare(a.startedAt));
      return { runs: summaries.slice(0, query.limit) };
    },
    getRun: (request) => {
      const run = findRun(request);
      const events = eventsOf(run);
      return { run: runSummary(run, events), steps: runSteps(events).steps.map((entry) => entry.step) };
    },
    listRunEvents: (request) => {
      const run = findRun(request);
      const query = routes.listRunEvents.query.parse(request.query);
      const all = eventsOf(run);
      const events: RunEvent[] = all.filter((event) => event.seq > query.after).slice(0, query.limit);
      return {
        events,
        lastSeq: events[events.length - 1]?.seq ?? query.after,
        complete:
          isFinal(all) &&
          (events.length === 0 || events[events.length - 1]?.seq === all[all.length - 1]?.seq),
      };
    },
    cancelRun: (request) => {
      const run = findRun(request);
      const { reason } = routes.cancelRun.body.parse(request.body);
      if (isFinal(eventsOf(run))) {
        throw new PlatformError('conflict', 'This run has already ended.');
      }
      run.cancelled = { at: now(), by: USERS.carla, reason };
      return { run: runSummary(run, eventsOf(run)) };
    },

    listApprovals: (request) => {
      const { state } = routes.listApprovals.query.parse(request.query);
      const approvals = runs
        .flatMap((run) => {
          const found = approvalRequest(run, eventsOf(run));
          return found === undefined ? [] : [found.approval];
        })
        .filter((approval) => state === undefined || approval.state === state)
        .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
      return { approvals };
    },
    getApproval: (request) => {
      const { approval, decision } = approvalDetail(request);
      const open = approval.state === 'pending';
      return {
        approval,
        ...(decision === undefined ? {} : { decision }),
        canDecide: open,
        ...(open ? {} : { cannotDecideReason: 'This request has already been decided.' }),
      };
    },
    decideApproval: (request) => {
      const { run, approval } = approvalDetail(request);
      const body = routes.decideApproval.body.parse(request.body);
      if (approval.state !== 'pending' || run.cancelled !== undefined) {
        throw new PlatformError('conflict', 'This request has already been decided.');
      }
      run.decision = { verdict: body.verdict, at: now(), by: USERS.carla, reason: body.reason };
      const decided = approvalRequest(run, eventsOf(run));
      if (decided?.decision === undefined) {
        throw new PlatformError('internal', 'The preview could not record the decision.');
      }
      return { approval: decided.approval, decision: decided.decision };
    },

    getRunTrace: (request) => {
      const run = findRun(request);
      return runTrace(run, eventsOf(run));
    },
    verifyRunAudit: (request) => {
      const run = findRun(request);
      return auditVerification(run, eventsOf(run), now());
    },
    getRunCost: (request) => {
      const run = findRun(request);
      return runCost(run, eventsOf(run));
    },
    listImprovements: () => ({ proposals }),
    decideImprovement: (request) => {
      const { proposalId } = routes.decideImprovement.params.parse(request.params);
      const { verdict } = routes.decideImprovement.body.parse(request.body);
      const current = proposals.find((proposal) => proposal.proposalId === proposalId);
      if (current === undefined) {
        throw notFound('This suggestion');
      }
      const proposal: ImprovementProposal = {
        ...current,
        status: verdict === 'accept' ? 'accepted' : 'rejected',
      };
      proposals = proposals.map((candidate) => (candidate.proposalId === proposalId ? proposal : candidate));
      return { proposal };
    },
  };

  return {
    async request(request): Promise<TransportResponse> {
      await seeded;
      if (latencyMs > 0) {
        await wait(latencyMs, request.signal);
      }
      try {
        const body: unknown = await handlers[request.route](request);
        return { status: 200, body };
      } catch (error) {
        if (error instanceof PlatformError) {
          return { status: error.status, body: error.toBody('preview') };
        }
        throw error;
      }
    },
  };
}
