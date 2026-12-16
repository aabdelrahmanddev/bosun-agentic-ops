import {
  type AnyRouteName,
  type AnyRouteResponse,
  allRoutes,
  type Connection,
  ConnectionIdSchema,
  type CustomPolicyPipeline,
  DEMO_TOOL_CATALOGUE,
  type EnforcementMode,
  type Environment,
  EnvironmentSchema,
  type EvaluationResult,
  type ImprovementProposal,
  type McpToolName,
  type OntologyElement,
  type OntologyVersion,
  OperatorRequestIdSchema,
  PLATFORM_ROLES,
  PlatformError,
  type PolicyRecord,
  type RunEvent,
  RunIdSchema,
  StaleCompiledVersionSchema,
  UserDisplaySchema,
  type UserId,
  type Workflow,
  type WorkflowDraft,
  WorkflowSchema,
  type WorkflowVersion,
  WorkflowVersionSchema,
} from '@bosun/contracts';
import { z } from 'zod';
import type { Transport, TransportRequest, TransportResponse } from '../src/api/transport.ts';
import {
  AGO,
  approvalId,
  connectionId,
  DEMO_CARGO,
  DISPLAY_NAMES,
  HOUR,
  hash,
  iso,
  MINUTE,
  MODELS,
  membership,
  operatorRequestId,
  PROMOTED_AFTER,
  runId,
  SEEDED_CARGO,
  tenant,
  USERS,
} from './fixtures/base.ts';
import {
  BOOKING,
  CONNECTORS,
  connections,
  contextAnswer,
  draftedIncrement,
  newConnection,
  ontologyElements,
  ontologyVersion,
  PERSONAS,
} from './fixtures/context.ts';
import {
  baselinePolicies,
  CUSTOM_POLICY_TEXT,
  customPolicy,
  improvements,
  PIPELINE_MS,
  pipeline,
  type StoredActivation,
  selection,
  variantPolicy,
  variantReport,
  variants,
  WEIGHT_POLICY_READING,
} from './fixtures/policies.ts';
import {
  approvalEvidence,
  approvalRequest,
  auditVerification,
  decisionRecords,
  hasEnded,
  operatorRequests,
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
  SAMPLE_MANIFEST,
  specHashOf,
  validateDraft,
  workflowDraft,
} from './fixtures/workflow.ts';

const routes = allRoutes;

export interface FixtureOptions {
  /** The clock. A test passes its own. */
  now?: () => number;
  /** Milliseconds between two events of a scripted run. */
  tickMs?: number;
  /** How long each answer takes, so that loading states can be seen. */
  latencyMs?: number;
  /**
   * Where the connections made in the preview are kept, so that they survive the page load of the consent
   * round trip. The preview passes session storage; tests leave it out and keep everything in memory.
   */
  storage?: Storage;
}

type Handler<Name extends AnyRouteName> = (
  request: TransportRequest,
) => AnyRouteResponse<Name> | Promise<AnyRouteResponse<Name>>;
type Handlers = { [Name in AnyRouteName]: Handler<Name> };

/** A connection made in the preview. Created again after consent, it is connected. */
const MadeConnectionSchema = z.object({
  id: ConnectionIdSchema,
  connector: z.string().min(1),
  environment: EnvironmentSchema,
  name: z.string().min(1),
  at: z.number(),
  consented: z.boolean(),
});
type MadeConnection = z.infer<typeof MadeConnectionSchema>;

const MADE_CONNECTIONS_KEY = 'bosun.preview.connections';

function loadMadeConnections(storage: Storage | undefined): MadeConnection[] {
  try {
    const stored = z
      .array(MadeConnectionSchema)
      .safeParse(JSON.parse(storage?.getItem(MADE_CONNECTIONS_KEY) ?? '[]'));
    return stored.success ? stored.data : [];
  } catch {
    return [];
  }
}

interface StoredVersion {
  version: WorkflowVersion;
  draft: WorkflowDraft;
  /** The fee-limit variant selected when the version compiled, for a version that posts fees (D-033). */
  compiledVariant?: string;
}

/** The tool whose limit the pack offers as variants. */
const VARIANT_TOOL = 'tms___postCharge';

const bindsVariantTool = (draft: WorkflowDraft) =>
  draft.spec.steps.some((step) => step.kind === 'tool' && step.tool === VARIANT_TOOL);

/** A prod promotion or rollback refused by the variant gate (D-033), shaped as the control plane refuses it. */
function variantGate(message: string, details: Record<string, string | undefined>): PlatformError {
  const named = Object.fromEntries(Object.entries(details).filter(([, value]) => value !== undefined));
  return new PlatformError('conflict', message, {
    details: { gate: true, reason: 'variant_mismatch', tool: VARIANT_TOOL, ...named },
  });
}

interface StoredPipeline {
  sentence: string;
  tools: readonly McpToolName[];
  createdAt: number;
  confirmed: boolean;
  /** The soak of the confirmed policy: log-only on test first, then enforce, then prod. */
  activations: StoredActivation[];
}

/** How long an evaluation runs in the preview. */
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
  const madeConnections: MadeConnection[] = loadMadeConnections(options.storage);
  const keepConnections = () =>
    options.storage?.setItem(MADE_CONNECTIONS_KEY, JSON.stringify(madeConnections));

  let elements: OntologyElement[] = ontologyElements(born);
  const approvedCount = () => elements.filter((element) => element.review.state === 'approved').length;
  // Each version is in the test graph and in prod before the workflow version compiled against it was created:
  // @11 before @1, @12 (with the Baltic Timber terms) before @2. Both after the sources they come from (`AGO`).
  let versions: OntologyVersion[] = [
    ontologyVersion(born - AGO.ontology12, 12, { test: true, prod: true }, approvedCount()),
    ontologyVersion(born - AGO.ontology11, 11, { test: true, prod: true }, approvedCount() - 1),
  ];

  const workflows = new Map<string, { workflow: Workflow; versions: StoredVersion[] }>();
  const evaluations = new Map<string, { startedAt: number }[]>();

  // Sam chose the €500 limit between the two seeded versions: @1 (prod) was compiled under €1,000 before.
  let selectedVariant = 'variant_run_fee_limit_50000';
  let selectedAt = born - AGO.selection;
  /** What the prod engine enforces for the fee limit: the variant of the version promoted there last. */
  let prodVariant = 'variant_run_fee_limit_100000';
  let selectedBy: string = USERS.sam;
  const pipelines = new Map<string, StoredPipeline>();
  const enforcement: Record<Environment, { mode: EnforcementMode; at: number; by: UserId }> = {
    test: { mode: 'ENFORCE', at: born - AGO.enforcing, by: USERS.sam },
    prod: { mode: 'ENFORCE', at: born - AGO.enforcing, by: USERS.sam },
  };
  /** The pack and its baseline were installed with the workspace, and enforce since the engines first did. */
  const packTimes = { createdAt: born - AGO.workspace, activatedAt: born - AGO.enforcing };
  let increments = 0;
  const hooks: AnyRouteResponse<'createWorkflowHook'>['hook'][] = [];

  const runs: ScriptedRun[] = [];
  let proposals: ImprovementProposal[] = [];

  /** Yesterday's run of the same workflow, already approved and completed: what the Learn stage shows first. */
  const yesterday: ScriptedRun = {
    runId: runId(104),
    approvalId: approvalId(104),
    startedAt: born - AGO.completedRun,
    initiator: 'hook-tms-manifest',
    tick: 4000,
    cargo: SEEDED_CARGO.completed,
    decision: {
      verdict: 'approve',
      at: born - AGO.completedRun + 9 * MINUTE,
      by: USERS.carla,
      reason: 'Three containers, three fees. Matches the weighbridge readings.',
    },
  };
  runs.push(yesterday);

  /**
   * The first run of @2 on test, a few hours after it was promoted there: the weight correction's outcome could
   * not be established, and Ben abandoned the run after checking the TMS. Its operator request is decided.
   */
  const abandoned: ScriptedRun = {
    runId: runId(102),
    approvalId: approvalId(102),
    startedAt: born - AGO.abandonedRun,
    initiator: 'hook-tms-manifest',
    tick: 4000,
    cargo: SEEDED_CARGO.abandoned,
    decision: { verdict: 'approve', at: born - AGO.abandonedRun + 12 * MINUTE, by: USERS.ben },
    operator: {
      requestId: operatorRequestId(1),
      decision: {
        value: 'abandon',
        at: born - AGO.abandonedRun + HOUR,
        by: USERS.ben,
        reason: `The TMS shows no weight change for ${SEEDED_CARGO.abandoned.weighings[0].containerNo} and the carrier is re-weighing it. Ending this run; the next manifest run will handle it.`,
      },
    },
  };
  runs.push(abandoned);

  /**
   * Three hours ago: the same lost response, still waiting for an operator. A first request for the park was
   * replaced when a later attempt of the task parked again with a new token; the run log shows both parks.
   */
  const parked: ScriptedRun = {
    runId: runId(105),
    approvalId: approvalId(105),
    startedAt: born - AGO.parkedRun,
    initiator: 'hook-tms-manifest',
    tick: 4000,
    cargo: SEEDED_CARGO.parked,
    decision: { verdict: 'approve', at: born - AGO.parkedRun + 8 * MINUTE, by: USERS.carla },
    operator: { supersededId: operatorRequestId(2), requestId: operatorRequestId(3) },
  };
  runs.push(parked);
  // Each proposal cites the runs its summary speaks of, and was drawn after the last of them.
  proposals = improvements(born - AGO.suggestions, {
    replayed: [parked.runId, yesterday.runId, abandoned.runId],
    vgm: [yesterday.runId, abandoned.runId],
  });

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

  const madeConnection = (made: MadeConnection): Connection[] => {
    const connector = CONNECTORS.find((candidate) => candidate.connector === made.connector);
    return connector === undefined
      ? []
      : [newConnection(made.at, made.id, connector, made.environment, made.name, made.consented)];
  };

  const allConnections = (): Connection[] => [
    ...baseConnections.filter(
      (base) =>
        !madeConnections.some(
          (made) => made.environment === base.environment && made.connector === base.target,
        ),
    ),
    ...madeConnections.flatMap(madeConnection),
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
    const stored: StoredVersion = {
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

  const customOf = (stored: StoredPipeline) =>
    customPolicy(
      stored.createdAt + PIPELINE_MS,
      stored.sentence,
      CUSTOM_POLICY_TEXT,
      WEIGHT_POLICY_READING,
      stored.tools,
      stored.activations,
    );

  const policies = (): PolicyRecord[] => [
    ...[...pipelines.values()].filter((stored) => stored.confirmed).map(customOf),
    variantPolicy(packTimes.createdAt, selectedAt, selectedVariant),
    ...baselinePolicies(packTimes),
  ];

  const evaluationsOf = (ref: string): EvaluationResult[] =>
    (evaluations.get(ref) ?? []).map((entry) =>
      evaluation(ref, entry.startedAt, now() - entry.startedAt >= EVALUATION_MS ? 'passed' : 'running'),
    );

  /** Only operators and owners see or answer operator requests, as the control plane checks it. */
  const requireOperator = () => {
    const deciders: readonly string[] = [PLATFORM_ROLES.owner, PLATFORM_ROLES.operator];
    if (!membership.roles.some((role) => deciders.includes(role))) {
      throw new PlatformError(
        'forbidden',
        'Only an operator or an owner of the tenant handles operator requests.',
      );
    }
  };

  const operatorEntries = () =>
    runs.flatMap((run) => {
      const events = eventsOf(run);
      const runStatus = runSummary(run, events).status;
      return operatorRequests(run, events).map((entry) => ({ ...entry, run, runStatus }));
    });

  const operatorEntry = (request: TransportRequest) => {
    const id = OperatorRequestIdSchema.parse(request.params.requestId);
    const found = operatorEntries().find((entry) => entry.request.requestId === id);
    if (found === undefined) {
      throw notFound('This operator request');
    }
    return found;
  };

  /** Why a request cannot be decided now, as the control plane words it. */
  const operatorRefusal = (entry: ReturnType<typeof operatorEntry>): string | undefined => {
    if (entry.request.state === 'decided') {
      return 'This request is already decided.';
    }
    if (entry.request.state === 'superseded') {
      return 'A later request for the same step replaced this one; decide that one instead.';
    }
    return ['completed', 'failed', 'cancelled'].includes(entry.runStatus)
      ? `The run is ${entry.runStatus}; there is nothing to resume.`
      : undefined;
  };

  const approvalDetail = (request: TransportRequest) => {
    const { approvalId: id } = routes.getApproval.params.parse(request.params);
    const run = runs.find((candidate) => candidate.approvalId === id);
    const found = run === undefined ? undefined : approvalRequest(run, eventsOf(run));
    if (run === undefined || found === undefined) {
      throw notFound('This approval request');
    }
    return { run, ...found };
  };

  /**
   * The workspace starts with the demo workflow in two versions: @1 live in prod, compiled under the €1,000
   * limit before Sam chose €500, so it is stale (D-033); @2 live in test, compiled under €500.
   */
  const seeded = (async () => {
    const first = workflowDraft(1, true);
    const prod = await saveVersion({ ...first, spec: { ...first.spec, ontology: 'hf-ontology@11' } });
    const firstCreated = born - AGO.version1;
    prod.version = WorkflowVersionSchema.parse({
      ...prod.version,
      stage: 'prod',
      bundleHash: await bundleHashOf(prod.draft),
      createdBy: USERS.ben,
      createdAt: iso(firstCreated),
      promotedBy: USERS.ben,
      promotedAt: iso(firstCreated + PROMOTED_AFTER.version1),
    });
    prod.compiledVariant = 'variant_run_fee_limit_100000';
    evaluations.set(prod.version.ref, [{ startedAt: firstCreated + 20 * MINUTE }]);

    const test = await saveVersion(workflowDraft(2, true));
    const entry = workflows.get(test.version.name);
    if (entry === undefined) {
      return;
    }
    const secondCreated = born - AGO.version2;
    test.version = WorkflowVersionSchema.parse({
      ...test.version,
      stage: 'test',
      bundleHash: await bundleHashOf(test.draft),
      createdBy: USERS.ben,
      createdAt: iso(secondCreated),
      promotedBy: USERS.ben,
      promotedAt: iso(secondCreated + PROMOTED_AFTER.version2),
    });
    test.compiledVariant = selectedVariant;
    entry.workflow = WorkflowSchema.parse({
      ...entry.workflow,
      live: { test: 2, prod: 1 },
      updatedAt: iso(secondCreated + PROMOTED_AFTER.version2),
    });
    evaluations.set(test.version.ref, [{ startedAt: secondCreated + 20 * MINUTE }]);
  })();

  /** Live versions compiled under another fee limit than the one selected now, as the control plane lists them. */
  const staleVersions = () =>
    [...workflows.values()].flatMap(({ workflow, versions }) =>
      (['test', 'prod'] as const).flatMap((environment) => {
        const stored = versions.find((candidate) => candidate.version.version === workflow.live[environment]);
        if (
          stored === undefined ||
          !bindsVariantTool(stored.draft) ||
          stored.compiledVariant === selectedVariant
        ) {
          return [];
        }
        return [
          StaleCompiledVersionSchema.parse({
            workflow: workflow.name,
            version: stored.version.version,
            environment,
            tool: VARIANT_TOOL,
            ...(stored.compiledVariant === undefined ? {} : { compiledVariant: stored.compiledVariant }),
            selectedVariant,
          }),
        ];
      }),
    );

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
    // As the control plane does: one connection per environment and connector, created again to update it.
    // A connector that needs consent answers with a consent URL until it is created again after the consent.
    createConnection: (request) => {
      const body = routes.createConnection.body.parse(request.body);
      const connector = CONNECTORS.find((candidate) => candidate.connector === body.connector);
      if (connector === undefined) {
        throw new PlatformError('validation', `There is no connector "${body.connector}" in the catalogue.`);
      }
      const existing = madeConnections.find(
        (made) => made.environment === body.environment && made.connector === body.connector,
      );
      const made: MadeConnection = existing ?? {
        id: connectionId(10 + madeConnections.length),
        connector: body.connector,
        environment: body.environment,
        name: body.displayName,
        at: now(),
        consented: false,
      };
      if (existing === undefined) {
        madeConnections.push(made);
      } else {
        made.name = body.displayName;
        made.consented = true;
      }
      keepConnections();
      const [connection] = madeConnection(made);
      if (connection === undefined) {
        throw new PlatformError('internal', 'The preview could not make the connection.');
      }
      return {
        connection,
        // The real answer leads to the provider's consent page, which returns to the app. The preview's
        // stand-in returns at once, with a page load, as the provider's redirect would.
        ...(connection.status === 'pending'
          ? { consentUrl: `${globalThis.location?.origin ?? 'http://localhost'}/connect?consent=preview` }
          : {}),
      };
    },
    testConnection: (request) => {
      const { tool } = routes.testConnection.body.parse(request.body);
      return tool === 'tms___getShipment'
        ? { ok: true, latencyMs: 212, result: BOOKING }
        : { ok: true, latencyMs: 164, result: { items: [] } };
    },
    listTools: () => ({ tools: [...DEMO_TOOL_CATALOGUE] }),
    listConnectors: () => ({ connectors: [...CONNECTORS] }),
    resolveUsers: (request) => {
      const { ids } = routes.resolveUsers.query.parse(request.query);
      return {
        users: ids.split(',').flatMap((id) => {
          const displayName = DISPLAY_NAMES[id.trim()];
          return displayName === undefined
            ? []
            : [UserDisplaySchema.parse({ userId: id.trim(), displayName })];
        }),
      };
    },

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
        now(),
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
    listPersonas: () => ({ personas: [...PERSONAS] }),
    draftOntologyIncrement: (request) => {
      const { document } = routes.draftOntologyIncrement.body.parse(request.body);
      const drafted = draftedIncrement(document, increments);
      increments += 1;
      elements = [...elements, ...drafted];
      return { elements: drafted, modelId: MODELS.agent };
    },

    draftWorkflow: () => {
      const draft = workflowDraft(1, false);
      return { draft, issues: validateDraft(draft), modelId: MODELS.agent };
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
      // The version's durable fee limit is the one selected now, and stays with it (D-033).
      if (bindsVariantTool(stored.draft)) {
        stored.compiledVariant = selectedVariant;
      }
      return { ok: true, issues, bundleHash };
    },
    promoteWorkflowVersion: (request) => {
      const stored = storedVersion(request);
      const { to } = routes.promoteWorkflowVersion.body.parse(request.body);
      const entry = workflows.get(stored.version.name);
      if (stored.version.bundleHash === undefined || entry === undefined) {
        throw new PlatformError('conflict', 'A version is promoted after it compiled.');
      }
      const binds = bindsVariantTool(stored.draft);
      if (to === 'prod' && binds && stored.compiledVariant !== selectedVariant) {
        throw variantGate(
          `Version ${stored.version.version} was compiled under ${stored.compiledVariant ?? 'no variant'} for ${VARIANT_TOOL}; the selection is now ${selectedVariant}. Compile a new version first.`,
          { compiledVariant: stored.compiledVariant, selectedVariant },
        );
      }
      if (to === 'prod' && binds && stored.compiledVariant !== undefined) {
        // The deployer installs in prod exactly the variant the version was compiled under.
        prodVariant = stored.compiledVariant;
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
      const compiled = variants().find((variant) => variant.variantId === stored.compiledVariant);
      return { bundle: await releaseBundle(stored.draft, stored.version, elements, compiled) };
    },
    getWorkflowVersionIssues: (request) => ({ issues: validateDraft(storedVersion(request).draft) }),
    getWorkflowTrigger: (request) => {
      const { name } = routes.getWorkflowTrigger.params.parse(request.params);
      const { environment } = routes.getWorkflowTrigger.query.parse(request.query);
      const entry = workflows.get(name);
      const number =
        (environment === undefined ? undefined : entry?.workflow.live[environment]) ??
        entry?.workflow.latestVersion;
      const stored = entry?.versions.find((candidate) => candidate.version.version === number);
      if (entry === undefined || stored === undefined) {
        throw notFound(`The workflow ${name}`);
      }
      const { trigger } = stored.draft.spec;
      const schema = stored.draft.schemas?.[trigger.schema];
      return {
        workflow: entry.workflow.name,
        version: stored.version.version,
        trigger,
        ...(schema === undefined ? {} : { schema }),
        ...(name === 'manifest-discrepancy' ? { samplePayload: SAMPLE_MANIFEST } : {}),
        hooks: hooks.filter((hook) => hook.workflow === name),
      };
    },
    createWorkflowHook: (request) => {
      const { name } = routes.createWorkflowHook.params.parse(request.params);
      const { environment } = routes.createWorkflowHook.body.parse(request.body);
      if (!workflows.has(name)) {
        throw notFound(`The workflow ${name}`);
      }
      const hookId = `hk_01JF5${String(hooks.length + 1).padStart(21, '0')}`;
      const hook = {
        hookId,
        workflow: name,
        environment,
        path: `/hooks/${hookId}`,
        createdBy: USERS.carla,
        createdAt: iso(now()),
      };
      hooks.push(routes.createWorkflowHook.response.shape.hook.parse(hook));
      // Shown once by the real API. This one is visibly test data.
      return { hook: hooks[hooks.length - 1] ?? hook, secret: hash(`preview-hook-secret-${hookId}`) };
    },
    rollbackWorkflow: (request) => {
      const { name } = routes.rollbackWorkflow.params.parse(request.params);
      const { environment } = routes.rollbackWorkflow.body.parse(request.body);
      const entry = workflows.get(name);
      const live = entry?.workflow.live[environment];
      const previous = entry?.versions
        .map((stored) => stored.version)
        .filter((version) => version.version < (live ?? 0) && version.promotedAt !== undefined)
        .sort((a, b) => b.version - a.version)[0];
      if (entry === undefined || previous === undefined) {
        throw new PlatformError('conflict', `No earlier version of ${name} was live in ${environment}.`);
      }
      // A prod rollback leaves the engine as it is, so the target must match what prod enforces (D-033).
      const target = entry.versions.find((stored) => stored.version.version === previous.version);
      if (
        environment === 'prod' &&
        target !== undefined &&
        bindsVariantTool(target.draft) &&
        target.compiledVariant !== prodVariant
      ) {
        throw variantGate(
          `Version ${previous.version} was compiled under ${target.compiledVariant ?? 'no variant'} for ${VARIANT_TOOL}; the prod engine enforces ${prodVariant}. Promote a version compiled under ${prodVariant} instead.`,
          { compiledVariant: target.compiledVariant, enforcedVariant: prodVariant },
        );
      }
      entry.workflow = {
        ...entry.workflow,
        live: { ...entry.workflow.live, [environment]: previous.version },
      };
      return { workflow: entry.workflow };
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
      staleVersions: staleVersions(),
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
        policy: variantPolicy(packTimes.createdAt, selectedAt, selectedVariant),
        staleVersions: staleVersions(),
      };
    },
    getVariantReport: (request) => {
      const { variantId } = routes.getVariantReport.params.parse(request.params);
      if (!variants().some((variant) => variant.variantId === variantId)) {
        throw notFound('This variant');
      }
      return variantReport(variantId, now());
    },
    getEnforcementMode: () => ({
      // The preview's gateways always agree with the record, so both pairs of who and when are sent.
      environments: (['test', 'prod'] as const).map((environment) => ({
        environment,
        mode: enforcement[environment].mode,
        recordedMode: enforcement[environment].mode,
        recordedAt: iso(enforcement[environment].at),
        recordedBy: enforcement[environment].by,
        updatedAt: iso(enforcement[environment].at),
        updatedBy: enforcement[environment].by,
      })),
    }),
    setEnforcementMode: (request) => {
      const { environment, mode } = routes.setEnforcementMode.body.parse(request.body);
      enforcement[environment] = { mode, at: now(), by: USERS.carla };
      const at = iso(now());
      return {
        environment,
        mode,
        recordedMode: mode,
        recordedAt: at,
        recordedBy: USERS.carla,
        updatedAt: at,
        updatedBy: USERS.carla,
      };
    },
    setPolicyActivation: (request) => {
      const { policyId } = routes.setPolicyActivation.params.parse(request.params);
      const { environment, mode } = routes.setPolicyActivation.body.parse(request.body);
      const stored = [...pipelines.values()].find(
        (candidate) => candidate.confirmed && customOf(candidate).policyId === policyId,
      );
      if (stored === undefined) {
        throw new PlatformError('conflict', 'Only custom policies are activated one by one.');
      }
      const on = (where: Environment) => stored.activations.find((entry) => entry.environment === where);
      if (mode === 'ENFORCE' && on(environment) === undefined) {
        throw new PlatformError(
          'conflict',
          'A policy enforces only after a log-only soak in the same environment.',
        );
      }
      if (environment === 'prod' && on('test')?.mode !== 'ENFORCE') {
        throw new PlatformError('conflict', 'A policy reaches prod only after it enforces on test.');
      }
      stored.activations = [
        ...stored.activations.filter((entry) => entry.environment !== environment),
        { environment, mode, at: now(), by: USERS.carla },
      ];
      return { policy: customOf(stored) };
    },
    draftCustomPolicy: (request) => {
      const body = routes.draftCustomPolicy.body.parse(request.body);
      const createdAt = now();
      pipelines.set(`cpl-${createdAt}`, {
        sentence: body.sentence,
        tools: body.tools,
        createdAt,
        confirmed: false,
        activations: [],
      });
      return { pipeline: pipelineOf(`cpl-${createdAt}`), modelId: MODELS.agent };
    },
    getCustomPolicy: (request) => ({
      pipeline: pipelineOf(routes.getCustomPolicy.params.parse(request.params).pipelineId),
    }),
    // As the control plane does: both readings must be confirmed, and the policy starts log-only on test.
    confirmCustomPolicy: (request) => {
      const { pipelineId } = routes.confirmCustomPolicy.params.parse(request.params);
      const body = routes.confirmCustomPolicy.body.parse(request.body);
      const stored = pipelines.get(pipelineId);
      if (stored === undefined || pipelineOf(pipelineId).state !== 'awaiting_confirmation') {
        throw new PlatformError('conflict', 'This rule is not waiting for a confirmation.');
      }
      if (!body.policyReadingConfirmed || !body.propertyReadingConfirmed) {
        throw new PlatformError(
          'validation',
          "Both readings, the policy's and the property's, must be confirmed.",
        );
      }
      stored.confirmed = true;
      stored.activations = [{ environment: 'test', mode: 'LOG_ONLY', at: now(), by: USERS.carla }];
      return { pipeline: pipelineOf(pipelineId), policy: customOf(stored) };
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
        cargo: DEMO_CARGO,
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
          hasEnded(run, all) &&
          (events.length === 0 || events[events.length - 1]?.seq === all[all.length - 1]?.seq),
      };
    },
    cancelRun: (request) => {
      const run = findRun(request);
      const { reason } = routes.cancelRun.body.parse(request.body);
      if (hasEnded(run, eventsOf(run))) {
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
      const reason = body.reason.trim();
      run.decision = {
        verdict: body.verdict,
        at: now(),
        by: USERS.carla,
        ...(reason === '' ? {} : { reason }),
      };
      const decided = approvalRequest(run, eventsOf(run));
      if (decided?.decision === undefined) {
        throw new PlatformError('internal', 'The preview could not record the decision.');
      }
      return { approval: decided.approval, decision: decided.decision };
    },

    listOperatorRequests: (request) => {
      requireOperator();
      const { state, runId: run } = routes.listOperatorRequests.query.parse(request.query);
      const requests = operatorEntries()
        .filter(
          (entry) =>
            (state === undefined || entry.request.state === state) &&
            (run === undefined || entry.request.runId === run),
        )
        .sort((a, b) => b.request.requestedAt.localeCompare(a.request.requestedAt))
        .map((entry) => ({ ...entry.request, runStatus: entry.runStatus }));
      return { requests };
    },
    getOperatorRequest: (request) => {
      requireOperator();
      const entry = operatorEntry(request);
      const refusal = operatorRefusal(entry);
      return {
        request: entry.request,
        runStatus: entry.runStatus,
        ...(entry.decision === undefined ? {} : { decision: entry.decision }),
        canDecide: refusal === undefined,
        ...(refusal === undefined ? {} : { cannotDecideReason: refusal }),
      };
    },
    decideOperatorRequest: (request) => {
      requireOperator();
      const entry = operatorEntry(request);
      const body = routes.decideOperatorRequest.body.parse(request.body);
      const refusal = operatorRefusal(entry);
      const park = entry.run.operator;
      if (refusal !== undefined || park === undefined) {
        throw new PlatformError('conflict', refusal ?? 'This run is not parked for an operator.');
      }
      park.decision = { value: body.decision, at: now(), by: USERS.carla, reason: body.reason };
      const decided = operatorRequests(entry.run, eventsOf(entry.run)).find(
        (candidate) => candidate.request.requestId === entry.request.requestId,
      );
      if (decided?.decision === undefined) {
        throw new PlatformError('internal', 'The decision could not be read back.');
      }
      return { request: decided.request, decision: decided.decision };
    },
    getApprovalEvidence: (request) => ({ evidence: approvalEvidence(approvalDetail(request).run) }),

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
    proposeImprovements: (request) => {
      const run = findRun(request);
      if (!hasEnded(run, eventsOf(run))) {
        throw new PlatformError('conflict', 'Suggestions are drawn from a run that has ended.');
      }
      const known = new Set(proposals.map((proposal) => proposal.proposalId));
      const drawn = improvements(now(), { replayed: [run.runId], vgm: [run.runId] }).map((proposal) => ({
        ...proposal,
        proposalId: known.has(proposal.proposalId)
          ? `${proposal.proposalId}-${run.runId.slice(-4)}`
          : proposal.proposalId,
      }));
      proposals = [...drawn, ...proposals];
      return { proposals: drawn, modelId: MODELS.agent };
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
